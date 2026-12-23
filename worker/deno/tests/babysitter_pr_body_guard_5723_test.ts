import { assert, assertFalse, assertStringIncludes } from "@std/assert";
import { guardPrBodyProposal } from "../lib/babysitter_pr_body_guard.ts";
import {
  githubClosingReferences,
  hasGithubClosingReference,
} from "../lib/pr_body.ts";

const REPO = "stSoftwareAU/NEAT-AI";

/**
 * A live body of the shape the cross-repository hand-off builds: it mirrors
 * `buildPrBody` in `cross_repo_pr_handoff.ts` (Issue #182). It has no worker
 * marker, and its branch is not an issue branch, so no issue governs it.
 */
function handoffBody(extraClose = ""): string {
  return [
    "Fixes the root cause of stSoftwareAU/Fleet#77 here, in the dependency's own repo.",
    "",
    "Fixes #4202",
    ...(extraClose === "" ? [] : ["", extraClose]),
    "",
    "**Head:** `fix/activation-log` → **base:** `main`",
    "",
    "Raised by the Vibe Coder worker on behalf of the run working stSoftwareAU/Fleet#77: the agent pushed the branch, and the worker opened this PR after validating the target as a declared dependency of that repo, reachable and pushable (Issue #182).",
    "",
    "**Do not auto-merge on the worker's behalf** — releasing this dependency is a human decision.",
  ].join("\n");
}

function guard(proposal: string, liveBody = handoffBody()): string {
  return guardPrBodyProposal({
    proposal,
    liveBody,
    summary: undefined,
    repo: REPO,
    headRefName: "fix/activation-log",
  });
}

function closes(body: string, issueNumber: number): boolean {
  return githubClosingReferences(body, REPO).some((ref) =>
    ref.issueNumber === issueNumber
  );
}

const PART_OF_PROPOSAL =
  "Part of #4202 — the issue stays open until its closing evidence is supplied.\n\nAdds the activation log.";

Deno.test("a Part of proposal on an ungoverned PR is not given its close back (Issue #5723)", () => {
  const body = guard(PART_OF_PROPOSAL);
  assertFalse(closes(body, 4202), body);
  assertStringIncludes(body, "Part of #4202");
});

Deno.test("a negated close on an ungoverned PR is rewritten, not published (Issue #5723)", () => {
  const body = guard(
    `${PART_OF_PROPOSAL}\n\nThe release log is still needed, so this PR does not close #4202.`,
  );
  assertFalse(closes(body, 4202), body);
  assertStringIncludes(body, "does not complete #4202");
  assertFalse(body.includes("does not close #4202"), body);
});

Deno.test("a negated close alone declines the restore on an ungoverned PR (Issue #5723)", () => {
  const body = guard(
    "Adds the activation log. This PR does not close #4202.",
  );
  assertFalse(closes(body, 4202), body);
  assertStringIncludes(body, "does not complete #4202");
});

Deno.test("every explicit non-closing reference declines the restore (Issue #5723)", () => {
  for (
    const reference of [
      "Ref #4202",
      "Refs #4202",
      "Refs: #4202",
      "References #4202",
      "Related to #4202",
      "Relates to #4202",
    ]
  ) {
    const body = guard(`${reference}.\n\nAdds the activation log.`);
    assertFalse(closes(body, 4202), `${reference}: ${body}`);
  }
});

Deno.test("a proposal with no issue reference still gets the close restored (Issue #5723)", () => {
  const body = guard("Rewritten description with no issue reference.");
  assert(hasGithubClosingReference(body, 4202, REPO), body);
});

Deno.test("only the issue the proposal names is declined (Issue #5723)", () => {
  const body = guard("Part of #4202.", handoffBody("Fixes #99"));
  assert(hasGithubClosingReference(body, 99, REPO), body);
  assertFalse(closes(body, 4202), body);
});

Deno.test("another repository's reference does not decline this repository's issue (Issue #5723)", () => {
  for (
    const proposal of [
      "Part of other/repo#4202.",
      "This does not close other/repo#4202.",
    ]
  ) {
    const body = guard(proposal);
    assert(hasGithubClosingReference(body, 4202, REPO), `${proposal}: ${body}`);
  }
});

Deno.test("a non-closing phrase quoted in code is not a choice (Issue #5723)", () => {
  const body = guard("Example: `Part of #4202` and `does not close #4202`.");
  assert(hasGithubClosingReference(body, 4202, REPO), body);
});
