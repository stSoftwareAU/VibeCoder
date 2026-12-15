/**
 * Mixed-verification intake (Issue #5971).
 *
 * An issue whose acceptance criteria mix executable code or CI criteria with
 * post-release human or production verification criteria cannot be
 * implemented and closed as one unit: the verification cannot pass until the
 * code is deployed, so the implementing run either waits forever or closes the
 * issue on evidence it never had. At intake the worker moves the verification
 * criteria into a standalone evidence successor issue, which waits for the
 * deployment of the parent (`Requires deployment of #N`, parsed by
 * `deployment_prerequisites.ts`), and releases the claim so the next cycle
 * implements the now code-only issue.
 *
 * Pure-code and pure-evidence issues are never split. A criterion phrased as a
 * precondition (`before activating`, `prior to switching on`, `until the owner
 * approves`, `unless`) or as an enablement gate (`stays disabled`, `disabled by
 * default`) gates a consequential step, so it stays in the code issue whatever
 * it verifies: the classifier never decides that a gate can wait for
 * deployment.
 *
 * A reused successor is trusted only when its body already carries the
 * parent's `Requires deployment of #N` and every criterion being moved;
 * otherwise the split is rejected and the parent is left unchanged.
 *
 * Every function here is pure except {@link runMixedVerificationIntake}, which
 * takes its filing and editing effects as injected dependencies.
 *
 * Uses Australian English throughout (behaviour, recognised, organisation, etc.).
 */

import {
  ANY_HEADING_RE,
  CHECKBOX_RE,
  extractAcceptanceCriteria,
  LIST_ITEM_RE,
} from "./acceptance_criteria_gate.ts";
import { extractDeploymentPrerequisites } from "./deployment_prerequisites.ts";
import type { RoutedIssueAction } from "./issue_routing_filing.ts";

/** How a single acceptance criterion is classified at intake. */
export type CriterionClass = "executable" | "post_release_evidence";

/** Maximum title length GitHub accepts comfortably for the successor. */
const SUCCESSOR_TITLE_MAX_CHARS = 200;

// A verification term. Literal alternation with one bounded `\b` on each end;
// no nested or overlapping quantifiers, so the pattern is ReDoS safe.
const VERIFICATION_TERM_RE =
  /\b(?:verif(?:y|ies|ied|ication)|confirm(?:s|ed)?|observ(?:e|es|ed|ation)|validat(?:e|es|ed|ion)|evidence|prove(?:s|n)?|sign-off|sign[ \t]+off|signoff|log[ \t]+in|login)\b/i;

// A post-release or real-world context. Each separator is a single bounded
// `[ \t]+` run, so no two quantifiers can overlap. The optional word after
// real/actual is a single `\w+` run followed by one `[ \t]+` run; the two are
// disjoint (a word character is never a space or tab), so it is ReDoS safe.
const POST_RELEASE_CONTEXT_RE = new RegExp(
  [
    String
      .raw`\bafter[ \t]+(?:the[ \t]+)?(?:deploy|deployment|deployed|release|merge)\b`,
    String.raw`\bpost(?:-|[ \t]+)(?:release|deploy|deployment)\b`,
    String.raw`\bonce[ \t]+(?:deployed|released|live)\b`,
    String.raw`\bin[ \t]+production\b`,
    String.raw`\bproduction[ \t]+(?:read|data|deployment|environment)\b`,
    String.raw`\blive[ \t]+(?:account|environment|client|system)\b`,
    String
      .raw`\b(?:real|actual)[ \t]+(?:\w+[ \t]+)?(?:account|client|user|broker|brokerage|device|login)\b`,
    String.raw`\b(?:is|are|was|were|been|gets?)[ \t]+deployed\b`,
    String.raw`\b(?:owner|operator)[ \t]+(?:verif|confirm|observ|check)\w*`,
  ].join("|"),
  "i",
);

// A precondition or enablement gate. A criterion that gates a later step
// (`before activating`, `prior to switching on`, `until the owner approves`,
// `unless`) is owed before that step, so it stays in the code issue whatever
// it verifies (PR #5974 review). Literal alternations with one bounded
// `[ \t]+` run each, so the pattern is ReDoS safe.
const ACTIVATION_GATE_RE =
  /\b(?:before|prior[ \t]+to|until|unless|pre-?conditions?|enablement)\b|\bstays?[ \t]+disabled\b|\bdisabled[ \t]+by[ \t]+default\b/i;

// Automated or hermetic checks. These run in CI and stay executable.
const AUTOMATED_CHECK_RE =
  /\b(?:automated[ \t]+tests?|unit[ \t]+tests?|regression[ \t]+tests?|hermetic|fixtures?|synthetic|in[ \t]+ci)\b/i;

/**
 * Classify one acceptance criterion.
 *
 * A criterion is post-release evidence only when it names a verification term
 * AND a post-release or real-world context, AND it is neither a precondition
 * or activation gate nor an automated check. Everything else stays executable, so the rule
 * fails towards keeping work in the code issue.
 *
 * @param text - One checkbox-stripped criterion, as `extractAcceptanceCriteria` returns it.
 */
export function classifyCriterion(text: string): CriterionClass {
  const evidence = VERIFICATION_TERM_RE.test(text) &&
    POST_RELEASE_CONTEXT_RE.test(text) &&
    !ACTIVATION_GATE_RE.test(text) &&
    !AUTOMATED_CHECK_RE.test(text);
  return evidence ? "post_release_evidence" : "executable";
}

/** The acceptance criteria of an issue body, split by classification. */
export interface MixedVerificationAssessment {
  /** True when the body carries both executable and post-release evidence criteria. */
  mixed: boolean;
  /** Criteria the code issue keeps, in body order. */
  executable: string[];
  /** Criteria that verify the deployed code, in body order. */
  evidence: string[];
}

/**
 * Assess an issue body's acceptance criteria for mixed verification.
 *
 * Reads the criteria with the existing `extractAcceptanceCriteria`. No criteria
 * list means nothing to split, so the body is not mixed.
 *
 * @param issueBody - The raw issue body.
 */
export function assessMixedVerification(
  issueBody: string,
): MixedVerificationAssessment {
  const executable: string[] = [];
  const evidence: string[] = [];
  for (const criterion of extractAcceptanceCriteria(issueBody)) {
    if (classifyCriterion(criterion) === "executable") {
      executable.push(criterion);
    } else {
      evidence.push(criterion);
    }
  }
  return {
    mixed: executable.length > 0 && evidence.length > 0,
    executable,
    evidence,
  };
}

/**
 * Draft the evidence successor issue for a parent's verification criteria.
 *
 * The `Requires deployment of #N` line is what holds the successor until
 * production deployment evidence contains #N (`deployment_prerequisites.ts`).
 * The body must not carry `Depends on`: that phrase is satisfied when #N
 * closes, which would release the successor before the deployment.
 *
 * @param parentNumber - The number of the issue the criteria were split from.
 * @param parentTitle - The parent's title.
 * @param evidence - The post-release verification criteria, verbatim.
 */
export function buildEvidenceSuccessorDraft(
  parentNumber: number,
  parentTitle: string,
  evidence: readonly string[],
): { title: string; body: string } {
  const title = `Verify #${parentNumber} after deployment: ${parentTitle}`
    .slice(
      0,
      SUCCESSOR_TITLE_MAX_CHARS,
    );
  const paragraph =
    `Post-release verification split from #${parentNumber} at intake (Issue #5971); ` +
    `it checks the code #${parentNumber} delivers once deployed, so it waits for ` +
    `the deployment and never holds #${parentNumber}'s merge or release; it holds ` +
    "no code change; on a failed check, record the result and its limitations " +
    "here and raise a separate, narrowly scoped code issue for the fix, then " +
    "verify again.";
  const body = [
    paragraph,
    "",
    `Requires deployment of #${parentNumber}`,
    "",
    "## Acceptance Criteria",
    ...evidence.map((criterion) => `- ${criterion}`),
    "",
    `<!-- vibe-evidence-successor parent="#${parentNumber}" -->`,
  ].join("\n");
  return { title, body };
}

/** Whether a line continues the list item above it (indented or not, non-blank). */
function isContinuationLine(line: string): boolean {
  return line.trim() !== "" &&
    !LIST_ITEM_RE.test(line) &&
    !ANY_HEADING_RE.test(line);
}

/**
 * The checkbox-stripped, whitespace-joined text of the list item starting at
 * `lines[start]`, and the index just past its continuation lines.
 */
function readListItem(
  lines: readonly string[],
  start: number,
): { text: string; end: number } {
  const parts = [LIST_ITEM_RE.exec(lines[start]!)![1]!.trim()];
  let end = start + 1;
  while (end < lines.length && isContinuationLine(lines[end]!)) {
    parts.push(lines[end]!.trim());
    end++;
  }
  const text = parts.join(" ").replace(CHECKBOX_RE, "").trim();
  return { text, end };
}

/**
 * Move the evidence criteria out of an issue body and onto a successor note.
 *
 * Removes each top-level list item (with its continuation lines) whose text
 * equals an evidence criterion, first occurrence each, then appends the
 * criteria under a marked section naming the successor. Fails closed: returns
 * `null` when an evidence criterion is not found, or when the criteria the body
 * still carries are not exactly the executable ones in their original order.
 *
 * @param body - The raw issue body.
 * @param evidence - The post-release criteria to move, as extracted.
 * @param successorNumber - The number of the successor issue.
 */
export function splitCriteriaFromBody(
  body: string,
  evidence: readonly string[],
  successorNumber: number,
): string | null {
  const expected = extractAcceptanceCriteria(body);
  for (const criterion of evidence) {
    const at = expected.indexOf(criterion);
    if (at >= 0) expected.splice(at, 1);
  }

  const lines = body.split(/\r?\n/);
  const pending = [...evidence];
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!LIST_ITEM_RE.test(lines[i]!)) {
      kept.push(lines[i]!);
      continue;
    }
    const item = readListItem(lines, i);
    const at = pending.indexOf(item.text);
    if (at >= 0) {
      pending.splice(at, 1);
      i = item.end - 1;
      continue;
    }
    kept.push(lines[i]!);
  }
  if (pending.length > 0) return null;

  const remaining = kept.join("\n").trimEnd();
  const note = [
    `## Post-release verification (split out to #${successorNumber})`,
    "",
    `<!-- vibe-evidence-split successor="#${successorNumber}" -->`,
    `These criteria verify the deployed code and moved to #${successorNumber}, which waits for this issue's deployment. They are not this issue's merge or closure criteria, and none of them is verified yet.`,
    "",
    ...evidence.map((criterion) => `- ${criterion}`),
  ].join("\n");
  const result = remaining === "" ? note : `${remaining}\n\n${note}`;

  const actual = extractAcceptanceCriteria(result);
  if (actual.length !== expected.length) return null;
  if (actual.some((criterion, index) => criterion !== expected[index])) {
    return null;
  }
  return result;
}

/** Injected effects for {@link runMixedVerificationIntake}. */
export interface MixedVerificationIntakeDeps {
  /** File the successor (or reuse an existing one) and report what happened. */
  fileSuccessor(
    draft: { title: string; body: string },
  ): Promise<{ action: RoutedIssueAction; number: number | null }>;
  /** Read an issue's current body (the reused successor's). */
  readIssueBody(issueNumber: number): Promise<string>;
  /** Replace the parent issue's body. */
  editIssueBody(body: string): Promise<void>;
}

/**
 * Why a reused successor cannot take the criteria being moved, or null when it
 * can (PR #5974 review).
 *
 * `fileRoutedIssue` reuses an owned open issue by title alone, and the title
 * names only the parent. A successor filed on an earlier attempt can therefore
 * lack a criterion added since, or carry another prerequisite; moving the
 * criteria out of the parent then would leave them owed by neither issue.
 *
 * @param successorBody - The reused successor's current body.
 * @param parentNumber - The parent the successor must wait for.
 * @param evidence - The criteria about to be moved, as extracted.
 */
export function reusedSuccessorGap(
  successorBody: string,
  parentNumber: number,
  evidence: readonly string[],
): string | null {
  if (!extractDeploymentPrerequisites(successorBody).includes(parentNumber)) {
    return `does not carry Requires deployment of #${parentNumber}`;
  }
  const carried = new Set(extractAcceptanceCriteria(successorBody));
  const missing = evidence.filter((criterion) => !carried.has(criterion));
  if (missing.length > 0) {
    return `lacks ${missing.map((criterion) => `"${criterion}"`).join(", ")}`;
  }
  return null;
}

/** The issue the intake runs on. */
export interface MixedVerificationIntakeInput {
  issueNumber: number;
  issueTitle: string;
  issueBody: string;
}

/** What the intake did. `rejected` always carries the error or refusal text. */
export type MixedVerificationIntakeOutcome =
  | { kind: "admitted" }
  | { kind: "split"; successor: number; action: RoutedIssueAction }
  | { kind: "rejected"; cause: string };

/**
 * Split a mixed issue at intake, or admit it unchanged.
 *
 * Order matters: the successor is filed before the parent is edited, so a
 * failed edit leaves a successor that the next cycle reuses rather than a
 * parent whose criteria were moved to nothing. A reused successor is read
 * back first, and the parent is edited only when it already carries every
 * criterion being moved and the parent's deployment prerequisite.
 *
 * @param input - The issue being admitted.
 * @param deps - The filing and editing effects.
 */
export async function runMixedVerificationIntake(
  input: MixedVerificationIntakeInput,
  deps: MixedVerificationIntakeDeps,
): Promise<MixedVerificationIntakeOutcome> {
  try {
    const assessment = assessMixedVerification(input.issueBody);
    if (!assessment.mixed) return { kind: "admitted" };

    const draft = buildEvidenceSuccessorDraft(
      input.issueNumber,
      input.issueTitle,
      assessment.evidence,
    );
    const filed = await deps.fileSuccessor(draft);
    if (
      (filed.action !== "created" && filed.action !== "reused") ||
      filed.number === null
    ) {
      return {
        kind: "rejected",
        cause: `evidence successor was ${filed.action} with number ${
          filed.number ?? "none"
        }; expected created or reused with a number`,
      };
    }

    if (filed.action === "reused") {
      const gap = reusedSuccessorGap(
        await deps.readIssueBody(filed.number),
        input.issueNumber,
        assessment.evidence,
      );
      if (gap !== null) {
        return {
          kind: "rejected",
          cause: `reused evidence successor #${filed.number} ${gap}; ` +
            `the parent is left unchanged, so every criterion stays owed`,
        };
      }
    }

    const newBody = splitCriteriaFromBody(
      input.issueBody,
      assessment.evidence,
      filed.number,
    );
    if (newBody === null) {
      return {
        kind: "rejected",
        cause:
          "could not move the verification criteria out of the acceptance list",
      };
    }

    await deps.editIssueBody(newBody);
    return {
      kind: "split",
      successor: filed.number,
      action: filed.action,
    };
  } catch (err) {
    return {
      kind: "rejected",
      cause: err instanceof Error ? err.message : String(err),
    };
  }
}
