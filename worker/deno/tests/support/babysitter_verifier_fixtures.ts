/**
 * Shared fixtures for the babysitter review verifier tests: a faked "checked"
 * pre-PR verifier result and a base `ReviewVerificationInput`.
 */
import type { ReviewVerificationInput } from "../../lib/babysitter_review_verifier.ts";
import type { EarlierVerdict } from "../../lib/earlier_findings.ts";
import type {
  PrePrVerifierResult,
  ReviewFinding,
} from "../../lib/pre_pr_verifier.ts";
import { makeRecordingLogger } from "./fake_claim_hub.ts";

/** The default review body: one finding in the fleet format. */
export const FIRST = "**`a.ts:1`**: first problem\n\n**Fix:** fix the first";

export function checked(
  earlierFindings: EarlierVerdict[],
  findings: ReviewFinding[] = [],
): PrePrVerifierResult {
  return {
    status: "checked",
    review: {
      summary: "checked",
      findings,
      testChanges: "none",
      testChangeNotes: [],
      unrelatedIssues: [],
      checklist: [],
      closure: [],
      earlierFindings,
    },
  };
}

export function verifierInput(
  overrides: Partial<ReviewVerificationInput> = {},
): ReviewVerificationInput {
  return {
    repo: "stSoftwareAU/NEAT-AI-Discovery",
    prNumber: 4611,
    repoPath: "/tmp/issue-checkout",
    title: "Fix the summary",
    body: "PR body as published",
    baseRef: "origin/main",
    reviews: [{ id: 1, body: FIRST }],
    timeoutSeconds: 60,
    logger: makeRecordingLogger().logger,
    ...overrides,
  };
}
