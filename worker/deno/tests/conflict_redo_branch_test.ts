/**
 * Fresh-branch redo after an abandoned PR (Issue #3033).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  freshRedoBranchName,
  loadAbandonedBranches,
  restartMarkerBranches,
} from "../lib/conflict_redo_branch.ts";

/** A raw REST comment object, in the shape `fetchIssueCommentPages` returns. */
function comment(body: string, login: string): unknown {
  return { body, user: { login } };
}

const FLEET = "vibe-worker";

Deno.test("#3033 - a restart marker's branch attribute is parsed", () => {
  const branches = restartMarkerBranches([
    comment(
      '<!-- vibe-merge-conflict-restart pr="o/r#34" branch="issue-12-foo" -->',
      FLEET,
    ),
  ]);
  assertEquals(branches, ["issue-12-foo"]);
});

Deno.test("#3033 - a marker with no branch attribute yields no branch", () => {
  const branches = restartMarkerBranches([
    comment('<!-- vibe-merge-conflict-restart pr="o/r#34" -->', FLEET),
  ]);
  assertEquals(branches, []);
});

Deno.test("#3033 - an unsafe branch attribute value is ignored", () => {
  const branches = restartMarkerBranches([
    comment(
      '<!-- vibe-merge-conflict-restart pr="o/r#34" branch="../etc/passwd" -->',
      FLEET,
    ),
    comment(
      '<!-- vibe-merge-conflict-restart pr="o/r#35" branch="$(rm -rf /)" -->',
      FLEET,
    ),
  ]);
  assertEquals(branches, []);
});

Deno.test("#3033 - a comment with no restart marker is ignored", () => {
  const branches = restartMarkerBranches([
    comment('just a normal comment, branch="issue-12-foo"', FLEET),
  ]);
  assertEquals(branches, []);
});

Deno.test("#3033 - the same branch named twice is deduplicated, order kept", () => {
  const branches = restartMarkerBranches([
    comment(
      '<!-- vibe-merge-conflict-restart pr="o/r#34" branch="issue-12-foo" -->',
      FLEET,
    ),
    comment(
      '<!-- vibe-merge-conflict-restart pr="o/r#36" branch="issue-12-bar" -->',
      FLEET,
    ),
    comment(
      '<!-- vibe-merge-conflict-restart pr="o/r#38" branch="issue-12-foo" -->',
      FLEET,
    ),
  ]);
  assertEquals(branches, ["issue-12-foo", "issue-12-bar"]);
});

Deno.test("#3033 - freshRedoBranchName returns the derived name when it is not abandoned", () => {
  assertEquals(freshRedoBranchName("issue-12-foo", []), "issue-12-foo");
  assertEquals(
    freshRedoBranchName("issue-12-foo", ["issue-12-bar"]),
    "issue-12-foo",
  );
});

Deno.test("#3033 - freshRedoBranchName appends -redo-1 on collision", () => {
  assertEquals(
    freshRedoBranchName("issue-12-foo", ["issue-12-foo"]),
    "issue-12-foo-redo-1",
  );
});

Deno.test("#3033 - freshRedoBranchName steps to -redo-2 when -redo-1 is also abandoned", () => {
  assertEquals(
    freshRedoBranchName("issue-12-foo", [
      "issue-12-foo",
      "issue-12-foo-redo-1",
    ]),
    "issue-12-foo-redo-2",
  );
});

/** A fake `gh` answering one page of REST comments, then an empty page. */
function fakeGh(comments: unknown[]): (args: string[]) => Promise<string> {
  return (args: string[]) => {
    const url = args[args.length - 1] ?? "";
    const pageMatch = /[?&]page=(\d+)/.exec(url);
    const page = pageMatch ? Number(pageMatch[1]) : 1;
    return Promise.resolve(page === 1 ? JSON.stringify(comments) : "[]");
  };
}

Deno.test("#3033 - loadAbandonedBranches counts a trusted marker", async () => {
  const result = await loadAbandonedBranches(
    "o/r",
    12,
    fakeGh([
      comment(
        '<!-- vibe-merge-conflict-restart pr="o/r#34" branch="issue-12-foo" -->',
        FLEET,
      ),
    ]),
    [FLEET],
  );
  if (!result.ok) throw new Error("expected ok");
  assertEquals(result.value, ["issue-12-foo"]);
});

Deno.test("#3033 - loadAbandonedBranches ignores an outsider's marker", async () => {
  const result = await loadAbandonedBranches(
    "o/r",
    12,
    fakeGh([
      comment(
        '<!-- vibe-merge-conflict-restart pr="o/r#34" branch="issue-12-foo" -->',
        "an-outsider",
      ),
    ]),
    [FLEET],
  );
  if (!result.ok) throw new Error("expected ok");
  assertEquals(result.value, []);
});

Deno.test("#3033 - loadAbandonedBranches fails loud on a gh failure", async () => {
  const result = await loadAbandonedBranches(
    "o/r",
    12,
    () => Promise.reject(new Error("gh exited 1")),
    [FLEET],
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertEquals(result.error.message, "gh exited 1");
  }
});

// ---------------------------------------------------------------------------
// Issue #6325: a person reopened the abandoned PR
// ---------------------------------------------------------------------------

const MARKER_AT = "2026-12-29T12:06:00Z";
const MARKED = {
  body:
    '<!-- vibe-merge-conflict-restart pr="o/r#34" branch="issue-12-foo" -->',
  user: { login: FLEET },
  created_at: MARKER_AT,
};

interface ReopenFake {
  prState?: string;
  headRef?: string;
  timeline?: unknown[] | Error;
  pr?: Error;
}

function reopenGh(fake: ReopenFake): (args: string[]) => Promise<string> {
  const comments = fakeGh([MARKED]);
  return (args: string[]) => {
    const url = args.find((a) => a.startsWith("repos/")) ?? "";
    if (url === "repos/o/r/pulls/34") {
      if (fake.pr) return Promise.reject(fake.pr);
      return Promise.resolve(JSON.stringify({
        state: fake.prState ?? "open",
        head: { ref: fake.headRef ?? "issue-12-foo" },
      }));
    }
    if (url.startsWith("repos/o/r/issues/34/timeline")) {
      if (fake.timeline instanceof Error) return Promise.reject(fake.timeline);
      return Promise.resolve(JSON.stringify([fake.timeline ?? []]));
    }
    return comments(args);
  };
}

const reopened = (login: string, at = "2026-12-29T12:50:00Z") => ({
  event: "reopened",
  created_at: at,
  actor: { login },
});

async function abandoned(fake: ReopenFake, logs: string[] = []) {
  const result = await loadAbandonedBranches(
    "o/r",
    12,
    reopenGh(fake),
    [FLEET],
    (m) => logs.push(m),
  );
  if (!result.ok) throw result.error;
  return result.value;
}

Deno.test("#6325 - an abandoned PR a person reopened after the marker is resumed, not redone", async () => {
  const logs: string[] = [];
  assertEquals(
    await abandoned({ timeline: [reopened("a-person")] }, logs),
    [],
  );
  assert(logs.some((l) => l.includes("resuming its branch issue-12-foo")));
});

Deno.test("#6325 - a closed PR, an open one never reopened, a reopen before the marker or by a fleet account still gets a fresh branch", async () => {
  assertEquals(
    await abandoned({ prState: "closed", timeline: [reopened("a-person")] }),
    ["issue-12-foo"],
  );
  assertEquals(await abandoned({ timeline: [] }), ["issue-12-foo"]);
  assertEquals(
    await abandoned({
      timeline: [reopened("a-person", "2026-12-29T11:00:00Z")],
    }),
    ["issue-12-foo"],
  );
  assertEquals(
    await abandoned({ timeline: [reopened(FLEET)] }),
    ["issue-12-foo"],
  );
  // The PR's head moved to another branch: the marker's branch stays abandoned.
  assertEquals(
    await abandoned({ headRef: "other", timeline: [reopened("a-person")] }),
    ["issue-12-foo"],
  );
});

Deno.test("#6325 - an unreadable PR or timeline keeps the fresh branch and logs why", async () => {
  for (
    const fake of [
      { pr: new Error("HTTP 502") },
      { timeline: new Error("HTTP 502") },
    ]
  ) {
    const logs: string[] = [];
    assertEquals(await abandoned(fake, logs), ["issue-12-foo"]);
    assert(logs.some((l) => l.includes("HTTP 502")), logs.join("\n"));
  }
});
