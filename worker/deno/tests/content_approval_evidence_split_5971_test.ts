/**
 * The content-approval exemption for the retired mixed-verification split
 * (Issue #5971) is gone (Issue #6334): a body carrying the old split note is
 * an ordinary edit of the approved text.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import {
  captureContentSnapshot,
  type ContentApprovalDeps,
  verifyContentUnchanged,
} from "../lib/content_approval_tracker.ts";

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

/** What the retired split wrote over `BODY`: the same lines, re-ordered. */
const RETIRED_SPLIT = [
  "## Acceptance Criteria",
  "- [ ] Unit tests cover the order-size calculation",
  "- [ ] PWA shows the new margin column",
  "",
  "",
  "## Post-release verification (split out to #88)",
  "",
  '<!-- vibe-evidence-split successor="#88" at="3:1" -->',
  "These criteria verify the deployed code and moved to #88, which waits for this issue's deployment. They are not this issue's merge or closure criteria, and none of them is verified yet.",
  "",
  "- [ ] Owner confirms the margin figure on the live IBKR account after deployment",
  "",
].join("\n");

Deno.test("content approval - a body carrying the retired split note is ordinary changed content (Issue #6334)", async () => {
  const deps = memoryDeps();
  const captured = await captureContentSnapshot(
    STATE_DIR,
    REPO,
    ISSUE,
    TITLE,
    BODY,
    AUTHOR,
    Math.floor(Date.now() / 1000),
    deps,
  );
  assertEquals(captured.ok, true);

  const statusOf = async (body: string) =>
    (await verifyContentUnchanged(STATE_DIR, REPO, ISSUE, TITLE, body, deps))
      .status;
  assertEquals(await statusOf(BODY), "unchanged");
  assertEquals(await statusOf(RETIRED_SPLIT), "changed");
});
