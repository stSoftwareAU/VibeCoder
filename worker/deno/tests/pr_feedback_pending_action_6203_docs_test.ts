/** Documentation-drift guard for pending actions versus issue criteria (Issue #6203). */
import { assert } from "@std/assert";
import { PR_RESPONSE_MESSAGE_FILE } from "../lib/worker_state_paths.ts";
import {
  assertPins,
  readRepoDoc,
  section,
  splitSection,
} from "./support/markdown_docs.ts";

for (
  const [path, heading] of [
    ["prompts/pr_feedback/prompt.md", "Decide, Never Hand Back"],
    [
      "docs/workflows/pr-feedback.md",
      "Pending actions and issue acceptance criteria",
    ],
  ] as const
) {
  Deno.test(`${path}: pending issue criteria retain their missing status and non-blocking treatment`, async () => {
    const scoped = section(await readRepoDoc(path), heading);
    assertPins(scoped, [
      "If the outstanding work or action is one of the issue's acceptance criteria, mark only that criterion `missing`",
      "with a reason starting `blocked: owner/repo#N —` or `external:`",
      `in the PR summary's \`## Acceptance Criteria\` block, and say so in \`${PR_RESPONSE_MESSAGE_FILE}\`. Reviewers record these and do not block on them.`,
    ]);
  });

  Deno.test(`${path}: pending trusted approval preserves summary and closing link while blocking the PR`, async () => {
    const scoped = section(await readRepoDoc(path), heading);
    const action = splitSection(scoped, "\n\n").find((part) =>
      part.includes(
        "Otherwise, the action is outside the issue's acceptance criteria",
      )
    );
    assert(
      action !== undefined,
      "no rule for actions outside the issue's criteria",
    );
    assertPins(action, [
      "Otherwise, the action is outside the issue's acceptance criteria (for example, a trusted person's approval of the issue): leave the summary and the closing link as they are; do not invent an acceptance criterion for it.",
      `Explain the pending action in \`${PR_RESPONSE_MESSAGE_FILE}\`. The approval finding still blocks the PR until a trusted person acts.`,
    ]);
  });
}
