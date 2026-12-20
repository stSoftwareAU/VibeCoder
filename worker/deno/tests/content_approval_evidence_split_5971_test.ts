/**
 * The mixed-verification split of a parent issue must pass the content-approval
 * digest by content, not by editor (Issue #5971, PR #5974 review finding).
 *
 * The intake moves post-release verification criteria into an evidence
 * successor and edits the parent body, as the fleet login and outside the
 * worker record block. The gate must not read that edit as an untrusted change
 * and escalate needs-human on the next scan. It recognises the edit by its
 * content: the split is exactly invertible, and the digest check accepts a body
 * whose inverse is the approved body only when re-splitting that inverse
 * reproduces the current body byte for byte. Author-blind, like
 * `worker_record_block.ts`.
 *
 * Fail direction, stated explicitly:
 *   - the "unchanged" cases FAIL without the `candidateApprovalBodies` change
 *     (`verifyContentUnchanged` returned `changed` for the split body) and PASS
 *     after it.
 *   - the "changed" cases pin what must still be caught: an unrelated edit, a
 *     forged note that moves an executable criterion, and an edit to the moved
 *     text inside the note.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import {
  captureContentSnapshot,
  type ContentApprovalDeps,
  verifyContentUnchanged,
} from "../lib/content_approval_tracker.ts";
import { runMixedVerificationIntake } from "../lib/mixed_verification_intake.ts";
import { upsertWorkerRecordLine } from "../lib/worker_record_block.ts";

const REPO = "stSoftwareAU/VibeCoder";
const ISSUE = 5800;
const STATE_DIR = "/tmp/content-approval-5971";
const AUTHOR = "human-maintainer";
const TITLE = "Show the margin column";
const BODY = [
  "## Acceptance Criteria",
  "- [ ] Unit tests cover the order-size calculation",
  "- [ ] PWA shows the new margin column",
  "- [ ] Owner confirms the margin figure on the live IBKR account after deployment",
].join("\n");

/** In-memory approval store, mirroring `content_approval_deferral_edit_test.ts`. */
function memoryDeps(): ContentApprovalDeps {
  const files = new Map<string, string>();
  return {
    readFile: (path: string) => {
      const content = files.get(path);
      if (content === undefined) {
        return Promise.reject(new Deno.errors.NotFound(path));
      }
      return Promise.resolve(content);
    },
    writeFile: (path: string, content: string) => {
      files.set(path, content);
      return Promise.resolve();
    },
    renameFile: (oldPath: string, newPath: string) => {
      const content = files.get(oldPath);
      if (content === undefined) {
        return Promise.reject(new Error(`File not found: ${oldPath}`));
      }
      files.set(newPath, content);
      files.delete(oldPath);
      return Promise.resolve();
    },
    removeFile: (path: string) => {
      files.delete(path);
      return Promise.resolve();
    },
  };
}

/** Approve `body`, then run the real intake over it; return the edited body. */
async function approveThenSplit(
  deps: ContentApprovalDeps,
  body: string,
): Promise<string> {
  const captured = await captureContentSnapshot(
    STATE_DIR,
    REPO,
    ISSUE,
    TITLE,
    body,
    AUTHOR,
    Math.floor(Date.now() / 1000),
    deps,
  );
  assertEquals(captured.ok, true);

  const state = { body };
  const outcome = await runMixedVerificationIntake(
    { issueNumber: ISSUE, issueTitle: TITLE, issueBody: body },
    {
      fileSuccessor: () => Promise.resolve({ action: "created", number: 88 }),
      readIssueBody: () => Promise.reject(new Error("not read for a creation")),
      editIssueBody: (edited) => {
        state.body = edited;
        return Promise.resolve();
      },
      detachFromMilestone: () => Promise.reject(new Error("must not detach")),
      askDecision: () => Promise.reject(new Error("must not ask")),
    },
  );
  assertEquals(outcome, { kind: "split", successor: 88, action: "created" });
  return state.body;
}

async function statusOf(deps: ContentApprovalDeps, body: string) {
  const result = await verifyContentUnchanged(
    STATE_DIR,
    REPO,
    ISSUE,
    TITLE,
    body,
    deps,
  );
  return result.status;
}

Deno.test("content approval - the intake's own split of the parent leaves the baseline verified (Issue #5971)", async () => {
  const deps = memoryDeps();
  const split = await approveThenSplit(deps, BODY);
  assertEquals(split.includes("split out to #88"), true);
  assertEquals(await statusOf(deps, split), "unchanged");
});

Deno.test("content approval - a split over a body with a record block still verifies (Issue #5971)", async () => {
  const deps = memoryDeps();
  const withBlock = upsertWorkerRecordLine(BODY, "Depends on #12");
  const split = await approveThenSplit(deps, withBlock);
  assertEquals(split.includes("Depends on #12"), true);
  assertEquals(await statusOf(deps, split), "unchanged");
});

Deno.test("content approval - an unrelated edit to a kept criterion after the split is changed (Issue #5971)", async () => {
  const deps = memoryDeps();
  const split = await approveThenSplit(deps, BODY);
  assertEquals(await statusOf(deps, split), "unchanged");
  const tampered = split.replace(
    "PWA shows the new margin column",
    "PWA publishes the production token",
  );
  assertEquals(await statusOf(deps, tampered), "changed");
});

Deno.test("content approval - a forged note moving an executable criterion is changed (Issue #5971)", async () => {
  const deps = memoryDeps();
  const split = await approveThenSplit(deps, BODY);
  assertEquals(await statusOf(deps, split), "unchanged");
  const forged = [
    "## Acceptance Criteria",
    "- [ ] PWA shows the new margin column",
    "- [ ] Owner confirms the margin figure on the live IBKR account after deployment",
    "",
    "",
    "## Post-release verification (split out to #88)",
    "",
    '<!-- vibe-evidence-split successor="#88" at="1:1" -->',
    "These criteria verify the deployed code and moved to #88, which waits for this issue's deployment. They are not this issue's merge or closure criteria, and none of them is verified yet.",
    "",
    "- [ ] Unit tests cover the order-size calculation",
    "",
  ].join("\n");
  assertEquals(await statusOf(deps, forged), "changed");
});

Deno.test("content approval - editing the moved text inside the note is changed (Issue #5971)", async () => {
  const deps = memoryDeps();
  const split = await approveThenSplit(deps, BODY);
  assertEquals(await statusOf(deps, split), "unchanged");
  const tampered = split.replace(
    "Owner confirms the margin figure",
    "Owner confirms nothing about the margin figure",
  );
  assertEquals(await statusOf(deps, tampered), "changed");
});
