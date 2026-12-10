/**
 * review-fleet-prs files the reviewer's out-of-scope findings as issues. A new
 * instance of a defect class that already has an open issue is added to that
 * issue as a comment instead of filed again, and a filed body carries the
 * footer exactly once (Issue #3598). An issue the reviewed PR closes on merge
 * is filed as new rather than commented on, since the comment would go with it
 * (Issue #5338).
 */
import { assert, assertEquals } from "@std/assert";
import {
  type FableReview,
  parseFableReview,
  REVIEW_MARKER,
  reviewBody,
  type UnrelatedIssue,
  unrelatedIssueBody,
} from "../../../.claude/skills/review-fleet-prs/scripts/review_log.ts";
import { fileUnrelatedIssues } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";

/** `fileUnrelatedIssues` against a private label cache, never the host's. */
async function fileUnrelated(
  ...args: [
    Parameters<typeof fileUnrelatedIssues>[0],
    Parameters<typeof fileUnrelatedIssues>[1],
    Parameters<typeof fileUnrelatedIssues>[2],
  ]
): ReturnType<typeof fileUnrelatedIssues> {
  const cacheDir = await Deno.makeTempDir();
  try {
    return await fileUnrelatedIssues(...args, cacheDir);
  } finally {
    await Deno.remove(cacheDir, { recursive: true });
  }
}

const fromFileUrl = (u: URL) => decodeURIComponent(u.pathname);
const BRIEF = fromFileUrl(
  new URL(
    "../../../prompts/pr_review_brief/prompt.md",
    import.meta.url,
  ),
);

const PR = {
  repo: "owner/repo",
  number: 7,
  url: "https://github.com/owner/repo/pull/7",
};

const issue = (over: Partial<UnrelatedIssue> = {}): UnrelatedIssue => ({
  title: "Guard misses a percent-encoded number segment",
  file: "lib/guard.ts",
  line: 12,
  body: "The guard reads the raw path.",
  ...over,
});

const review = (unrelatedIssues: UnrelatedIssue[]): FableReview => ({
  summary: "ok",
  findings: [],
  testChanges: "none",
  testChangeNotes: [],
  unrelatedIssues,
  checklist: [],
});

const count = (text: string, needle: string) => text.split(needle).length - 1;

/** A `gh` stub that records every call and answers from `answers`. */
function ghStub(
  answers: { view?: unknown; viewThrows?: boolean; list?: unknown[] },
) {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const [cmd, sub] = args;
    if (cmd === "issue" && sub === "view") {
      if (answers.viewThrows) return Promise.reject(new Error("gh: boom"));
      return Promise.resolve(JSON.stringify(answers.view));
    }
    if (cmd === "issue" && sub === "list") {
      return Promise.resolve(JSON.stringify(answers.list ?? []));
    }
    if (cmd === "issue" && sub === "create") {
      return Promise.resolve("https://github.com/owner/repo/issues/900");
    }
    if (cmd === "issue" && sub === "comment") return Promise.resolve("");
    if (cmd === "label" && sub === "create") return Promise.resolve("");
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  const did = (sub: string) =>
    calls.filter((c) => c[0] === "issue" && c[1] === sub);
  return { gh, calls, did };
}

Deno.test("parseFableReview keeps a positive whole-number existingIssue and drops any other value (Issue #3598)", () => {
  // At most three unrelated issues are kept per review, so two parses.
  const parse = (values: unknown[]) =>
    parseFableReview(JSON.stringify({
      ...review([]),
      unrelatedIssues: values.map((existingIssue, i) =>
        issue({ title: `t${i}`, existingIssue: existingIssue as number })
      ),
    })).unrelatedIssues.map((i) => i.existingIssue);
  assertEquals(parse([3568, 0, "3568"]), [3568, undefined, undefined]);
  assertEquals(parse([-4, 1.5, 12]), [undefined, undefined, 12]);
});

Deno.test("unrelatedIssueBody writes the footer once even when the reviewer's body already carries it (Issue #3598)", () => {
  const withFooter = issue({
    body: [
      "The guard reads the raw path.",
      "",
      `Found while reviewing ${PR.url}, but outside that PR's scope.`,
      "",
      `_${REVIEW_MARKER}._`,
    ].join("\n"),
  });
  const body = unrelatedIssueBody(withFooter, PR);
  assertEquals(count(body, "Found while reviewing"), 1);
  assertEquals(count(body, REVIEW_MARKER), 1);
  assert(body.includes("The guard reads the raw path."));
});

Deno.test("an unrelated issue naming an open existing issue is added there as a comment, not filed (Issue #3598)", async () => {
  const stub = ghStub({
    view: {
      number: 3568,
      url: "https://github.com/owner/repo/issues/3568",
      title: "Umbrella",
      state: "OPEN",
      closedByPullRequestsReferences: [],
    },
  });
  const filed = await fileUnrelated(
    PR,
    review([issue({ existingIssue: 3568 })]),
    stub.gh,
  );
  assertEquals(stub.did("create").length, 0, "no new issue is filed");
  const comments = stub.did("comment");
  assertEquals(comments.length, 1);
  assertEquals(comments[0]![2], "3568");
  assertEquals(filed, [{
    number: 3568,
    url: "https://github.com/owner/repo/issues/3568",
    title: "Umbrella",
    addedTo: true,
  }]);
});

Deno.test("an existingIssue that is closed, or cannot be read, still files a new issue (Issue #3598)", async () => {
  for (
    const answers of [
      {
        view: {
          number: 3568,
          url: "u",
          title: "t",
          state: "CLOSED",
          closedByPullRequestsReferences: [],
        },
      },
      { viewThrows: true },
    ]
  ) {
    const stub = ghStub(answers);
    const filed = await fileUnrelated(
      PR,
      review([issue({ existingIssue: 3568 })]),
      stub.gh,
    );
    assertEquals(stub.did("comment").length, 0);
    assertEquals(stub.did("create").length, 1, "the finding is never lost");
    assertEquals(filed.map((f) => f.number), [900]);
  }
});

Deno.test("an existingIssue the reviewed PR closes is filed as a new issue, with no comment on it (Issue #5338)", async () => {
  const stub = ghStub({
    view: {
      number: 3568,
      url: "https://github.com/owner/repo/issues/3568",
      title: "Umbrella",
      state: "OPEN",
      closedByPullRequestsReferences: [
        {
          number: 7,
          url: "https://github.com/owner/repo/pull/7",
          repository: { name: "repo", owner: { login: "owner" } },
        },
      ],
    },
  });
  const filed = await fileUnrelated(
    PR,
    review([issue({ existingIssue: 3568 })]),
    stub.gh,
  );
  assertEquals(stub.did("comment").length, 0, "no comment on the umbrella");
  assertEquals(stub.did("create").length, 1, "the finding is filed as new");
  assertEquals(filed.map((f) => f.number), [900]);
  assert(!filed.some((f) => "addedTo" in f), "nothing is added to an issue");
});

Deno.test("the closing check matches the repository case-insensitively (Issue #5338)", async () => {
  const stub = ghStub({
    view: {
      number: 3568,
      url: "https://github.com/owner/repo/issues/3568",
      title: "Umbrella",
      state: "OPEN",
      closedByPullRequestsReferences: [
        {
          number: 7,
          url: "https://github.com/Owner/Repo/pull/7",
          repository: { name: "Repo", owner: { login: "Owner" } },
        },
      ],
    },
  });
  const filed = await fileUnrelated(
    PR,
    review([issue({ existingIssue: 3568 })]),
    stub.gh,
  );
  assertEquals(stub.did("comment").length, 0, "no comment on the umbrella");
  assertEquals(stub.did("create").length, 1, "the finding is filed as new");
  assertEquals(filed.map((f) => f.number), [900]);
});

Deno.test("an open existingIssue closed only by another PR, or by PR 7 of another repository, still gets the comment (Issue #5338)", async () => {
  const stub = ghStub({
    view: {
      number: 3568,
      url: "https://github.com/owner/repo/issues/3568",
      title: "Umbrella",
      state: "OPEN",
      closedByPullRequestsReferences: [
        {
          number: 8,
          url: "https://github.com/owner/repo/pull/8",
          repository: { name: "repo", owner: { login: "owner" } },
        },
        {
          number: 7,
          url: "https://github.com/owner/other/pull/7",
          repository: { name: "other", owner: { login: "owner" } },
        },
      ],
    },
  });
  const filed = await fileUnrelated(
    PR,
    review([issue({ existingIssue: 3568 })]),
    stub.gh,
  );
  const comments = stub.did("comment");
  assertEquals(comments.length, 1);
  assertEquals(comments[0]![2], "3568");
  assertEquals(stub.did("create").length, 0);
  assertEquals(filed.map((f) => f.addedTo), [true]);
});

Deno.test("an issue view without closedByPullRequestsReferences is filed as new rather than commented (Issue #5338)", async () => {
  const stub = ghStub({
    view: {
      number: 3568,
      url: "https://github.com/owner/repo/issues/3568",
      title: "Umbrella",
      state: "OPEN",
    },
  });
  await fileUnrelated(
    PR,
    review([issue({ existingIssue: 3568 })]),
    stub.gh,
  );
  assertEquals(
    stub.did("comment").length,
    0,
    "a malformed view is not commented on",
  );
  assertEquals(stub.did("create").length, 1, "the finding is filed as new");
});

Deno.test("with no existingIssue, an open issue with the same title is linked and nothing is filed (Issue #3598)", async () => {
  const stub = ghStub({
    list: [{ number: 41, url: "u41", title: issue().title }],
  });
  const filed = await fileUnrelated(PR, review([issue()]), stub.gh);
  assertEquals(stub.did("create").length, 0);
  assertEquals(stub.did("view").length, 0);
  assertEquals(filed.map((f) => f.number), [41]);
});

Deno.test("reviewBody names an issue the instance was added to, apart from newly filed ones (Issue #3598)", () => {
  const body = reviewBody("approved", review([]), [], [
    { number: 900, url: "u900", title: "New one" },
    { number: 3568, url: "u3568", title: "Umbrella", addedTo: true },
  ]);
  assert(body.includes("- #900 New one"));
  assert(/- #3568 Umbrella \(added as a new instance\)/.test(body));
});

Deno.test("the shared review brief tells the reviewer to search by file and defect class and to name an open issue in existingIssue (Issue #3598)", async () => {
  const skill = (await Deno.readTextFile(BRIEF)).replace(/\s+/g, " ");
  assert(
    skill.includes('"existingIssue"'),
    "the JSON contract names existingIssue",
  );
  assert(
    /search[^.]*by the file path/i.test(skill),
    "the search goes by file path, not only the title",
  );
  assert(
    /same defect class/i.test(skill),
    "a match is the same defect class, including an umbrella issue",
  );
});
