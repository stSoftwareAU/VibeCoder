/**
 * Dependabot upkeep of the review-fleet-prs skill: update approved behind
 * heads through GitHub, leave conflicts to the PR babysitter, arm auto-merge once current.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { updateBranchOnce } from "../../../.claude/skills/review-fleet-prs/scripts/branch_update.ts";
import { dependabotAction } from "../../../.claude/skills/review-fleet-prs/scripts/dependabot.ts";
import {
  pass,
  type SearchPr,
} from "../../../.claude/skills/review-fleet-prs/scripts/gate.ts";

import { _resetBaseProtectionMemo } from "../lib/pr_auto_merge.ts";
import { _resetMergeQueueMemo } from "../lib/merge_queue_runtime.ts";
import { strictRefreshFixture } from "./support/strict_refresh_fixture.ts";
import {
  BRANCH_FILES,
  DELIVERED_FILES,
  makeTrialOrigin,
} from "./support/review_trial_origin.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";

const HEAD_SHA = "a".repeat(40);
const NEXT_HEAD_SHA = "b".repeat(40);

const pr = (over: Partial<SearchPr> = {}): SearchPr => ({
  number: 30,
  title: "chore: bump x",
  url: "https://github.com/o/r/pull/30",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  autoMergeRequest: null,
  headRefOid: HEAD_SHA,
  baseRefName: "Develop",
  repository: {
    nameWithOwner: "o/r",
    defaultBranchRef: { name: "Develop" },
    autoMergeAllowed: true,
    squashMergeAllowed: true,
    mergeCommitAllowed: true,
  },
  author: { login: "app/dependabot" },
  commits: {
    nodes: [{
      commit: {
        statusCheckRollup: { state: "SUCCESS" },
        checkSuites: { nodes: [] },
      },
    }],
  },
  reviews: { nodes: [] },
  ...over,
});

const approved = {
  nodes: [{
    author: { login: "nleck" },
    state: "APPROVED",
    body: "",
    commit: { oid: HEAD_SHA },
  }],
};

async function upkeep(
  prs: SearchPr[],
  dir: string,
  refusal?: string,
  options: {
    compare?: { delivered: string[]; branch: string[] };
    clone?: (args: string[]) => Promise<string>;
    /** The base branch's commit; a real origin passes its own tip. */
    baseSha?: string;
    /** Answers a call ahead of the defaults below. */
    answer?: (args: string[]) => Promise<string> | undefined;
  } = {},
) {
  // pr_auto_merge.ts memoises what it reads about a base per process.
  _resetBaseProtectionMemo();
  _resetMergeQueueMemo();
  const calls: string[][] = [];
  const result = await pass(new Set(["o/r"]), new Set(["nleck"]), "nleck", {
    dir,
    gh: (args) => {
      calls.push(args);
      const answered = options.answer?.(args);
      if (answered !== undefined) return answered;
      if (args[0] === "api" && args[1] === "graphql") {
        return Promise.resolve(JSON.stringify({
          data: {
            search: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: prs,
            },
          },
        }));
      }
      if (args[0] === "pr" && args[1] === "view") {
        const candidate = prs.find((item) => item.number === Number(args[2]));
        return Promise.resolve(JSON.stringify({
          state: "OPEN",
          isDraft: candidate?.isDraft ?? false,
          baseRefName: candidate?.baseRefName ?? "main",
          headRefName: "dependabot/npm_and_yarn/x",
          headRefOid: candidate?.headRefOid ?? HEAD_SHA,
          autoMergeRequest: candidate?.autoMergeRequest ?? {},
          reviewDecision: "APPROVED",
          mergeable: candidate?.mergeable ?? "MERGEABLE",
          mergeStateStatus: candidate?.mergeStateStatus ?? "BEHIND",
        }));
      }
      if (args[0] === "api" && args[1]?.includes("/rules/branches/")) {
        return Promise.resolve("[[]]");
      }
      if (args[0] === "api" && args[1]?.includes("/branches/")) {
        return Promise.resolve(JSON.stringify({
          protection: null,
          commit: { sha: options.baseSha ?? "c".repeat(40) },
        }));
      }
      if (args[0] === "repo" && args[1] === "clone" && options.clone) {
        return options.clone(args);
      }
      if (args[0] === "api" && args[1]?.includes("/compare/")) {
        // `head...base` is what the base delivered; `base...head` the branch's.
        const delivered = prs.some((item) =>
          args[1]!.includes(`/compare/${item.headRefOid}...`)
        );
        return Promise.resolve(JSON.stringify(
          options.compare
            ? (delivered ? options.compare.delivered : options.compare.branch)
            : [],
        ));
      }
      if (args[3]?.endsWith("/update-branch") && refusal) {
        return Promise.reject(new Error(refusal));
      }
      // This repo has no INTENT.md (Issue #5675).
      if (args[1]?.includes("/contents/INTENT.md")) {
        return Promise.reject(new Error("gh: Not Found (HTTP 404)"));
      }
      if (args[1]?.includes("/files")) return Promise.resolve("[]");
      // No PR comments: gh prints an empty JSON list (Issue #4398).
      if (args[1]?.endsWith("/comments")) return Promise.resolve("[]");
      return Promise.resolve("{}");
    },
  });
  return { calls, result };
}

Deno.test("Dependabot upkeep updates an approved behind head once, using its head lease and no comment (Issue #3663)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const behind = pr({
      mergeStateStatus: "BEHIND",
      reviews: approved,
      autoMergeRequest: { enabledAt: "t" },
    });
    // A pre-upgrade rebase cache must neither suppress the update nor be
    // rewritten by the replacement upkeep path.
    const oldCache = `{"o/r#30":"${HEAD_SHA}"}`;
    await Deno.writeTextFile(`${dir}/dependabot-rebase.json`, oldCache);
    const first = await upkeep([behind], dir);
    assertEquals(first.result.upkeep, ["o/r#30 branch update requested"]);
    assertEquals(first.calls.filter((c) => c[3]?.endsWith("/update-branch")), [[
      "api",
      "--method",
      "PUT",
      "repos/o/r/pulls/30/update-branch",
      "-f",
      `expected_head_sha=${HEAD_SHA}`,
    ]]);
    assertEquals(first.calls.some((c) => c.includes("comment")), false);
    assertEquals(
      await Deno.readTextFile(`${dir}/dependabot-rebase.json`),
      oldCache,
    );
    const second = await upkeep([behind], dir);
    assertEquals(second.result.upkeep, []);
    assertEquals(
      second.calls.some((c) => c[3]?.endsWith("/update-branch")),
      false,
    );
    const next = {
      ...behind,
      headRefOid: NEXT_HEAD_SHA,
      reviews: {
        nodes: [{ ...approved.nodes[0]!, commit: { oid: NEXT_HEAD_SHA } }],
      },
    };
    const third = await upkeep([next], dir);
    assertEquals(third.result.upkeep, ["o/r#30 branch update requested"]);
    assertEquals(
      third.calls.some((c) => c.includes(`expected_head_sha=${NEXT_HEAD_SHA}`)),
      true,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Dependabot upkeep leaves unapproved, stale, other-reviewer, draft and conflicting heads untouched (Issue #3663)", async () => {
  for (
    const [over, expected] of [
      [{}, []],
      [{
        reviews: { nodes: [{ ...approved.nodes[0]!, commit: { oid: "old" } }] },
      }, []],
      [{
        reviews: {
          nodes: [{ ...approved.nodes[0]!, author: { login: "other" } }],
        },
      }, []],
      [{ reviews: approved, isDraft: true }, []],
      [{ reviews: approved, mergeable: "CONFLICTING" }, [
        "o/r#30 conflicting, left to the PR babysitter",
      ]],
    ] as [Partial<SearchPr>, string[]][]
  ) {
    const dir = await Deno.makeTempDir();
    try {
      const { calls, result } = await upkeep([
        pr({ mergeStateStatus: "BEHIND", ...over }),
      ], dir);
      assertEquals(result.upkeep, expected);
      assertEquals(
        calls.some((c) =>
          c.includes("comment") || c.includes("PUT") || c.includes("merge")
        ),
        false,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

const approvedAt = (sha: string) => ({
  nodes: [{
    author: { login: "nleck" },
    state: "APPROVED",
    body: "",
    commit: { oid: sha },
  }],
});

const updateRequested = (calls: string[][]) =>
  calls.some((c) => c[3]?.endsWith("/update-branch"));

// Issue #5691: the base delivered the cap fix and the Dependabot branch adds a
// consumer of the obsolete cap under another file name, so the compare API's
// file names do not overlap. Real git, a real origin and the stateful GitHub
// fake are the only boundaries.
Deno.test("Dependabot upkeep holds a cross-file replay of a delivered fix once per head (Issue #5691)", async () => {
  const dir = await Deno.makeTempDir();
  const origin = await makeTrialOrigin("Develop", {
    feature: "dependabot/npm_and_yarn/w",
    stale: "dependabot/npm_and_yarn/x",
    conflict: "dependabot/npm_and_yarn/y",
  }, { repo: "o/r" });
  try {
    const sha = origin.tips.stale;
    const behind = pr({
      mergeStateStatus: "BEHIND",
      headRefOid: sha,
      reviews: approvedAt(sha),
      autoMergeRequest: { enabledAt: "t" },
    });
    const options = {
      compare: { delivered: DELIVERED_FILES, branch: BRANCH_FILES.stale },
      baseSha: origin.baseTip,
      clone: origin.gh(() => Promise.reject(new Error("only clones"))),
    };
    const first = await upkeep([behind], dir, undefined, options);
    assertEquals(first.result.upkeep.length, 1);
    const line = first.result.upkeep[0]!;
    assert(
      line.startsWith(
        "o/r#30 branch update held for the delivered-fix check: branch refresh held (Issue #5691): PR #30",
      ),
      line,
    );
    assertStringIncludes(line, "Delivered-fix guard");
    assertEquals(updateRequested(first.calls), false);
    const second = await upkeep([behind], dir, undefined, options);
    assertEquals(second.result.upkeep, []);
    assertEquals(updateRequested(second.calls), false);
    assertEquals(origin.cloneDirs.length, 1, "a recorded head is not retried");
  } finally {
    await origin.dispose();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Dependabot upkeep refreshes a lockfile-only PR without a trial when the base delivered code (Issue #5691)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const behind = pr({
      mergeStateStatus: "BEHIND",
      reviews: approved,
      autoMergeRequest: { enabledAt: "t" },
    });
    const { calls, result } = await upkeep([behind], dir, undefined, {
      compare: {
        delivered: DELIVERED_FILES,
        branch: ["package-lock.json", "docs/notes.md"],
      },
      clone: () =>
        Promise.reject(new Error("an independent PR needs no clone")),
    });
    assertEquals(result.upkeep, ["o/r#30 branch update requested"]);
    assertEquals(updateRequested(calls), true);
    assertEquals(
      calls.some((c) => c[0] === "repo" && c[1] === "clone"),
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Dependabot upkeep retries a head whose trial could not clone, records no failure, and refreshes it once the clone works (Issue #5691)", async () => {
  const dir = await Deno.makeTempDir();
  const origin = await makeTrialOrigin("Develop", {
    feature: "dependabot/npm_and_yarn/x",
    stale: "dependabot/npm_and_yarn/y",
    conflict: "dependabot/npm_and_yarn/z",
  }, { repo: "o/r" });
  try {
    const sha = origin.tips.feature;
    const behind = pr({
      mergeStateStatus: "BEHIND",
      headRefOid: sha,
      reviews: approvedAt(sha),
      autoMergeRequest: { enabledAt: "t" },
    });
    const compare = {
      delivered: DELIVERED_FILES,
      branch: BRANCH_FILES.feature,
    };
    const offline = {
      compare,
      baseSha: origin.baseTip,
      clone: () => Promise.reject(new Error("clone refused: network down")),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { calls, result } = await upkeep([behind], dir, undefined, offline);
      assertEquals(result.upkeep, []);
      assertEquals(updateRequested(calls), false);
    }
    await assertRejects(
      () => Deno.readTextFile(`${dir}/dependabot-failed.json`),
      Deno.errors.NotFound,
    );
    const online = await upkeep([behind], dir, undefined, {
      compare,
      baseSha: origin.baseTip,
      clone: origin.gh(() => Promise.reject(new Error("only clones"))),
    });
    assertEquals(online.result.upkeep, ["o/r#30 branch update requested"]);
    assertEquals(updateRequested(online.calls), true);
  } finally {
    await origin.dispose();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Dependabot branch update refusal reports its cause and waits for another head (Issue #3663)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const behind = pr({
      mergeStateStatus: "BEHIND",
      reviews: approved,
      autoMergeRequest: { enabledAt: "t" },
    });
    const first = await upkeep(
      [behind],
      dir,
      "gh api: HTTP 422: expected head sha\nmore",
    );
    assertEquals(first.result.upkeep, [
      "o/r#30 branch update failed: Failed to update branch for PR #30 in o/r: gh api: HTTP 422: expected head sha",
    ]);
    assertEquals(first.calls.some((c) => c.includes("comment")), false);
    const second = await upkeep([behind], dir);
    assertEquals(second.result.upkeep, []);
    assertEquals(second.calls.some((c) => c.includes("PUT")), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

async function postReview(
  dir: string,
  live: Record<string, unknown> = {},
  refusal = false,
  headSha = HEAD_SHA,
  options: {
    number?: number;
    stateDir?: string;
    barrier?: string;
    restricted?: boolean;
  } = {},
) {
  const number = options.number ?? 30;
  const stateDir = options.stateDir ?? `${dir}/state`;
  await Deno.mkdir(`${dir}/bin`, { recursive: true });
  await Deno.writeTextFile(`${dir}/calls`, "");
  await Deno.writeTextFile(
    `${dir}/config.json`,
    JSON.stringify({ repos: ["o/r"], service_accounts: ["nleck"] }),
  );
  const state = JSON.stringify({
    headRefOid: headSha,
    baseRefName: "Develop",
    headRefName: "dependabot/npm_and_yarn/x",
    state: "OPEN",
    mergeStateStatus: "BEHIND",
    isDraft: false,
    mergeable: "MERGEABLE",
    ...live,
  });
  await writeExecutableScript(
    `${dir}/bin/gh`,
    `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/calls"
if [ "$1 $2" = "pr view" ]; then
  echo '${state}'
elif [ "$1" = "api" ] && echo "$2" | grep -q '/compare/'; then
  echo '[]'
elif [ "$1" = "api" ] && echo "$2" | grep -q '/rules/branches/'; then
  echo '[[]]'
elif [ "$1" = "api" ] && echo "$2" | grep -q '/branches/'; then
  echo '{"protection":null,"commit":{"sha":"cccccccccccccccccccccccccccccccccccccccc"}}'
elif [ "$1 $2 $3" = "api --method PUT" ]; then
  touch "${dir}/updating"
  if [ -n "${options.barrier ?? ""}" ]; then
    touch "${options.barrier}/${number}"
    while [ ! -f "${options.barrier}/release-${number}" ]; do sleep 0.02; done
  fi
  if [ "${refusal}" = "true" ]; then
    echo "HTTP 422: expected head sha" >&2
    exit 1
  fi
  echo '{}'
else
  echo '{}'
fi
`,
  );
  await writeExecutableScript(
    `${dir}/bin/ps`,
    `#!/bin/sh
touch "${dir}/lock-probe"
echo "$2"
`,
  );
  await Deno.writeTextFile(
    `${dir}/input.json`,
    JSON.stringify({
      pr: {
        repo: "o/r",
        number,
        title: "Bump dependency",
        url: "https://github.com/o/r/pull/30",
        baseRef: "Develop",
        headSha,
        kind: "dependabot",
        testChanges: { removed: [], edited: [] },
        checklistState: { problem: null, expected: [] },
        previousFindings: [],
      },
      review: {
        summary: "Looks right.",
        findings: [],
        testChanges: "none",
      },
    }),
  );
  const out = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      ...(options.restricted
        ? [
          "--allow-run=gh,git,osascript",
          "--allow-read",
          "--allow-write",
          "--allow-env=HOME,XDG_STATE_HOME,GIT_COMMAND_TIMEOUT,GIT_MERGE_TIMEOUT,VIBE_AUDIT_DISABLED,GH_TOKEN,GIT_CONFIG_COUNT",
        ]
        : ["--allow-all"]),
      new URL(
        "../../../.claude/skills/review-fleet-prs/scripts/post.ts",
        import.meta.url,
      ).pathname,
      `--input=${dir}/input.json`,
      `--config=${dir}/config.json`,
      "--reviewer=nleck",
      `--state-dir=${stateDir}`,
    ],
    env: { PATH: `${dir}/bin:${Deno.env.get("PATH")}`, HOME: dir },
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  const result = JSON.parse(new TextDecoder().decode(out.stdout).trim());
  const calls = (await Deno.readTextFile(`${dir}/calls`)).trim().split(
    "\n",
  );
  return { result, calls };
}

Deno.test("post approves a Dependabot PR before the leased update and refuses stale, draft or conflicting updates (Issue #3663)", async () => {
  for (
    const [live, shouldUpdate] of [
      [{}, true],
      [{ headRefOid: "new-head" }, false],
      [{ isDraft: true }, false],
      [{ mergeable: "CONFLICTING" }, false],
    ] as [Record<string, unknown>, boolean][]
  ) {
    const dir = await Deno.makeTempDir({ prefix: "post-3663-" });
    try {
      const { result, calls } = await postReview(dir, live);
      const update = calls.findIndex((c) => c.includes("/update-branch"));
      assertEquals(update >= 0, shouldUpdate);
      assertEquals(result.branchUpdated === true, shouldUpdate);
      assertEquals(calls.some((c) => c.includes("@dependabot")), false);
      if (shouldUpdate) {
        assertStringIncludes(calls[update]!, `expected_head_sha=${HEAD_SHA}`);
        const approval = calls.findIndex((c) => c.includes("--approve"));
        assert(approval >= 0 && approval < update);
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("post and gate share successful and refused branch-update memory across heads (Issue #3663)", async () => {
  for (const firstPath of ["post", "gate"]) {
    for (const refusal of [false, true]) {
      const dir = await Deno.makeTempDir({ prefix: "post-memory-3663-" });
      try {
        const stateDir = `${dir}/state`;
        await Deno.mkdir(stateDir);
        await Deno.writeTextFile(
          `${stateDir}/branch-update.json`,
          JSON.stringify({ "other/repo#1": "other-head" }),
        );
        await Deno.writeTextFile(
          `${stateDir}/dependabot-failed.json`,
          JSON.stringify({
            "o/r#30 auto-merge": HEAD_SHA,
            "other/repo#2 branch-update": "other-head",
          }),
        );
        const behind = pr({
          mergeStateStatus: "BEHIND",
          reviews: approved,
          autoMergeRequest: { enabledAt: "t" },
        });
        if (firstPath === "post") {
          const first = await postReview(dir, {}, refusal);
          assertEquals(
            first.calls.filter((c) => c.includes("/update-branch")).length,
            1,
          );
          assertEquals(first.result.branchUpdated === true, !refusal);
          if (refusal) {
            assertStringIncludes(
              first.result.branchUpdateError,
              "HTTP 422: expected head sha",
            );
          }
        } else {
          const first = await upkeep(
            [behind],
            stateDir,
            refusal ? "HTTP 422: expected head sha" : undefined,
          );
          assertEquals(first.calls.filter((c) => c.includes("PUT")).length, 1);
        }
        const repeatPost = await postReview(dir, {}, refusal);
        assertEquals(
          repeatPost.calls.some((c) => c.includes("/update-branch")),
          false,
        );
        assertEquals(repeatPost.result.branchUpdated, undefined);
        const repeatGate = await upkeep([behind], stateDir);
        assertEquals(repeatGate.calls.some((c) => c.includes("PUT")), false);
        assertEquals(repeatGate.result.upkeep, []);
        assertEquals(
          JSON.parse(await Deno.readTextFile(`${stateDir}/branch-update.json`)),
          {
            "other/repo#1": "other-head",
            ...(!refusal ? { "o/r#30": HEAD_SHA } : {}),
          },
        );
        assertEquals(
          JSON.parse(
            await Deno.readTextFile(`${stateDir}/dependabot-failed.json`),
          ),
          {
            "o/r#30 auto-merge": HEAD_SHA,
            "other/repo#2 branch-update": "other-head",
            ...(refusal ? { "o/r#30 branch-update": HEAD_SHA } : {}),
          },
        );
        const next = await postReview(
          dir,
          { headRefOid: NEXT_HEAD_SHA },
          false,
          NEXT_HEAD_SHA,
        );
        assertEquals(next.result.branchUpdated, true);
        assertEquals(
          next.calls.filter((c) => c.includes("/update-branch")).length,
          1,
        );
        assert(
          next.calls.some((c) =>
            c.includes(`expected_head_sha=${NEXT_HEAD_SHA}`)
          ),
        );
        const nextGate = await upkeep([{
          ...behind,
          headRefOid: NEXT_HEAD_SHA,
          reviews: {
            nodes: [{ ...approved.nodes[0]!, commit: { oid: NEXT_HEAD_SHA } }],
          },
        }], stateDir);
        assertEquals(nextGate.calls.some((c) => c.includes("PUT")), false);
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    }
  }
});

async function waitForFile(path: string | string[]) {
  const paths = typeof path === "string" ? [path] : path;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    for (const candidate of paths) {
      try {
        await Deno.stat(candidate);
        return;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Timed out waiting for subprocess barrier ${paths.join(", ")}`,
  );
}

Deno.test("overlapping post processes preserve both PRs in shared upkeep memory (Issue #3663)", async () => {
  for (const refusal of [false, true]) {
    const dir = await Deno.makeTempDir({ prefix: "overlap-post-3663-" });
    const stateDir = `${dir}/state`;
    const barrier = `${dir}/barrier`;
    await Deno.mkdir(barrier);
    const first = postReview(`${dir}/first`, {}, refusal, HEAD_SHA, {
      number: 30,
      stateDir,
      barrier,
    });
    const second = postReview(`${dir}/second`, {}, refusal, HEAD_SHA, {
      number: 31,
      stateDir,
      barrier,
    });
    try {
      // Both real post processes have read the shared cache and reached the
      // API before either finishes. The second writer must merge the first.
      await Promise.all([
        waitForFile(`${barrier}/30`),
        waitForFile(`${barrier}/31`),
      ]);
      await Deno.writeTextFile(`${barrier}/release-30`, "");
      const firstResult = await first;
      await Deno.writeTextFile(`${barrier}/release-31`, "");
      const secondResult = await second;
      for (const posted of [firstResult, secondResult]) {
        assertEquals(
          posted.calls.filter((c) => c.includes("/update-branch")).length,
          1,
        );
        assertEquals(posted.result.branchUpdated === true, !refusal);
      }
      const file = refusal ? "dependabot-failed.json" : "branch-update.json";
      const suffix = refusal ? " branch-update" : "";
      assertEquals(JSON.parse(await Deno.readTextFile(`${stateDir}/${file}`)), {
        [`o/r#30${suffix}`]: HEAD_SHA,
        [`o/r#31${suffix}`]: HEAD_SHA,
      });
      const next = await upkeep(
        [30, 31].map((number) =>
          pr({
            number,
            mergeStateStatus: "BEHIND",
            reviews: approved,
            autoMergeRequest: { enabledAt: "t" },
          })
        ),
        stateDir,
      );
      assertEquals(next.calls.some((c) => c.includes("PUT")), false);
    } finally {
      await Deno.writeTextFile(`${barrier}/release-30`, "");
      await Deno.writeTextFile(`${barrier}/release-31`, "");
      await Promise.allSettled([first, second]);
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("overlapping posts request a shared PR head only once (Issue #3663)", async () => {
  for (const refusal of [false, true]) {
    const dir = await Deno.makeTempDir({ prefix: "same-head-post-3663-" });
    const stateDir = `${dir}/state`;
    const barrier = `${dir}/barrier`;
    await Deno.mkdir(barrier);
    const first = postReview(`${dir}/first`, {}, refusal, HEAD_SHA, {
      stateDir,
      barrier,
    });
    const posts = [first];
    try {
      await waitForFile(`${barrier}/30`);
      const second = postReview(`${dir}/second`, {}, refusal, HEAD_SHA, {
        stateDir,
        barrier,
      });
      posts.push(second);
      // The second process has either contended on the real PR lock (whose
      // liveness probe uses ps), or wrongly reached the update endpoint.
      await waitForFile([`${dir}/second/lock-probe`, `${dir}/second/updating`]);
      await Deno.writeTextFile(`${barrier}/release-30`, "");
      await first;
      const result = await second;
      assertEquals(
        result.calls.some((c) => c.includes("/update-branch")),
        false,
      );
      assertEquals(result.result.branchUpdated, undefined);
      assertEquals(result.result.branchUpdateError, undefined);
    } finally {
      await Deno.writeTextFile(`${barrier}/release-30`, "");
      await Promise.allSettled(posts);
      await Deno.remove(dir, { recursive: true });
    }
  }
});

Deno.test("upkeep memory surfaces an atomic replacement failure (Issue #3663)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/branch-update.json`);
    await assertRejects(
      () =>
        updateBranchOnce(
          {
            repo: "o/r",
            number: 30,
            headSha: HEAD_SHA,
            baseRefName: "Develop",
          },
          dir,
          (args) => {
            if (args[0] === "pr" && args[1] === "view") {
              return Promise.resolve(JSON.stringify({
                state: "OPEN",
                isDraft: false,
                baseRefName: "Develop",
                headRefName: "dependabot/npm_and_yarn/x",
                headRefOid: HEAD_SHA,
                autoMergeRequest: {},
                reviewDecision: "APPROVED",
                mergeable: "MERGEABLE",
                mergeStateStatus: "BEHIND",
              }));
            }
            if (args[1]?.includes("/compare/")) return Promise.resolve("[]");
            if (args[1]?.includes("/rules/branches/")) {
              return Promise.resolve("[[]]");
            }
            if (args[1]?.includes("/branches/")) {
              return Promise.resolve(
                '{"protection":null,"commit":{"sha":"cccccccccccccccccccccccccccccccccccccccc"}}',
              );
            }
            return Promise.resolve("{}");
          },
          undefined,
          undefined,
          { auditDir: `${dir}/audit`, runId: "reviewer:test" },
        ),
      Error,
      "atomicWrite",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a persistence lock timeout after the API request stays a loud write failure (Issue #3663)", async () => {
  const dir = await Deno.makeTempDir();
  let calls = 0;
  try {
    await Deno.writeTextFile(
      `${dir}/branch-update.json.lock`,
      JSON.stringify({
        token: "another-writer",
        pid: Deno.pid,
        acquiredAt: new Date().toISOString(),
      }),
    );
    await assertRejects(
      () =>
        updateBranchOnce(
          {
            repo: "o/r",
            number: 30,
            headSha: HEAD_SHA,
            baseRefName: "Develop",
          },
          dir,
          (args) => {
            if (args[0] === "pr" && args[1] === "view") {
              return Promise.resolve(JSON.stringify({
                state: "OPEN",
                isDraft: false,
                baseRefName: "Develop",
                headRefName: "dependabot/npm_and_yarn/x",
                headRefOid: HEAD_SHA,
                autoMergeRequest: {},
                reviewDecision: "APPROVED",
                mergeable: "MERGEABLE",
                mergeStateStatus: "BEHIND",
              }));
            }
            if (args[1]?.includes("/compare/")) return Promise.resolve("[]");
            if (args[1]?.includes("/rules/branches/")) {
              return Promise.resolve("[[]]");
            }
            if (args[1]?.includes("/branches/")) {
              return Promise.resolve(
                '{"protection":null,"commit":{"sha":"cccccccccccccccccccccccccccccccccccccccc"}}',
              );
            }
            calls++;
            return Promise.resolve("{}");
          },
          undefined,
          undefined,
          { auditDir: `${dir}/audit`, runId: "reviewer:test" },
        ),
      Error,
      "could not take the lock",
    );
    assertEquals(calls, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("gate rechecks a post update written after its initial cache read (Issue #3663)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "gate-post-overlap-3663-" });
  const calls: string[][] = [];
  try {
    const result = await pass(new Set(["o/r"]), new Set(["nleck"]), "nleck", {
      dir: `${dir}/state`,
      gh: async (args) => {
        calls.push(args);
        if (args[0] === "api" && args[1] === "graphql") {
          await postReview(dir);
          return JSON.stringify({
            data: {
              search: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  pr({
                    mergeStateStatus: "BEHIND",
                    reviews: approved,
                    autoMergeRequest: { enabledAt: "t" },
                  }),
                ],
              },
            },
          });
        }
        // No PR comments: gh prints an empty JSON list (Issue #4398).
        if (args[1]?.endsWith("/comments")) return "[]";
        return "{}";
      },
    });
    assertEquals(calls.some((c) => c.includes("PUT")), false);
    assertEquals(result.upkeep, []);
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${dir}/state/branch-update.json`)),
      { "o/r#30": HEAD_SHA },
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("post persists upkeep memory with the documented granular permissions (Issue #3663)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "post-permissions-3663-" });
  try {
    const posted = await postReview(dir, {}, false, HEAD_SHA, {
      restricted: true,
    });
    assertEquals(posted.result.branchUpdated, true);
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${dir}/state/branch-update.json`)),
      { "o/r#30": HEAD_SHA },
    );
    const repeated = await postReview(dir, {}, false, HEAD_SHA, {
      restricted: true,
    });
    assertEquals(
      repeated.calls.some((c) => c.includes("/update-branch")),
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a contended PR lock reports its cause without caching an unsent update or stopping other PRs (Issue #3663)", async () => {
  const dir = await Deno.makeTempDir();
  const lock = `${dir}/branch-update-${encodeURIComponent("o/r#30")}.lock`;
  try {
    await Deno.writeTextFile(
      lock,
      JSON.stringify({
        token: "held-by-another-process",
        pid: Deno.pid,
        acquiredAt: new Date().toISOString(),
      }),
    );
    const behind = pr({
      mergeStateStatus: "BEHIND",
      reviews: approved,
      autoMergeRequest: { enabledAt: "t" },
    });
    const result = await upkeep([behind, { ...behind, number: 31 }], dir);
    assertEquals(
      result.calls.filter((c) => c.includes("PUT")).map((c) => c[3]),
      ["repos/o/r/pulls/31/update-branch"],
    );
    assertStringIncludes(
      result.result.upkeep[0]!,
      "o/r#30 branch update failed: could not take the lock",
    );
    assertStringIncludes(result.result.upkeep[0]!, "held by");
    assertEquals(result.result.upkeep[1], "o/r#31 branch update requested");
    await Deno.remove(lock);
    const retry = await upkeep([behind], dir);
    assertEquals(
      retry.calls.filter((c) => c.includes("PUT")).map((c) => c[3]),
      ["repos/o/r/pulls/30/update-branch"],
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an approved behind Dependabot PR arms auto-merge; unapproved or conflicting PRs wait", () => {
  assertEquals(
    dependabotAction(
      pr({ mergeStateStatus: "BEHIND", reviews: approved }),
      "nleck",
    ).kind,
    "auto-merge",
  );
  assertEquals(
    dependabotAction(pr({ mergeStateStatus: "BEHIND" }), "nleck")
      .kind,
    "none",
  );
  assertEquals(
    dependabotAction(pr({ mergeable: "CONFLICTING" }), "nleck").kind,
    "none",
  );
  assertEquals(
    dependabotAction(pr({ mergeStateStatus: "BEHIND" }), "nleck").kind,
    "none",
  );
});

Deno.test("an approved, up-to-date Dependabot PR gets auto-merge armed with the repo's allowed method", () => {
  assertEquals(
    dependabotAction(pr({ reviews: approved }), "nleck"),
    { kind: "auto-merge", method: "squash" },
  );
  assertEquals(
    dependabotAction(
      pr({
        reviews: approved,
        repository: { ...pr().repository, squashMergeAllowed: false },
      }),
      "nleck",
    ),
    { kind: "auto-merge", method: "merge" },
    "uses merge when the repository disables squash",
  );
});

Deno.test("no auto-merge without the reviewer's approval at the head, when already armed, or when the repo forbids it", () => {
  assertEquals(dependabotAction(pr(), "nleck").kind, "none");
  const stale = {
    nodes: [{ ...approved.nodes[0]!, commit: { oid: "older" } }],
  };
  assertEquals(
    dependabotAction(pr({ reviews: stale }), "nleck").kind,
    "none",
  );
  assertEquals(
    dependabotAction(
      pr({ reviews: approved, autoMergeRequest: { enabledAt: "t" } }),
      "nleck",
    ),
    { kind: "none", reason: "auto-merge armed" },
  );
  assertEquals(
    dependabotAction(
      pr({
        reviews: approved,
        repository: { ...pr().repository, autoMergeAllowed: false },
      }),
      "nleck",
    ),
    { kind: "none", reason: "repo does not allow auto-merge" },
  );
  assertEquals(
    dependabotAction(
      pr({ isDraft: true, mergeStateStatus: "BEHIND" }),
      "nleck",
    ),
    { kind: "none", reason: "draft" },
  );
});

/** Strict classic protection, which the rules endpoint does not show. */
const CLASSIC_STRICT = {
  enabled: true,
  required_status_checks: { strict: true, contexts: ["gate"], checks: [] },
};

for (const classicOnly of [false, true]) {
  Deno.test(`strict base arms an approved behind Dependabot PR before owned refresh${classicOnly ? ", strict in classic protection only (Issue #5693)" : ""}`, async () => {
    const dir = await Deno.makeTempDir();
    const fixture = strictRefreshFixture("o/r", "Develop", "nleck");
    if (classicOnly) {
      fixture.state.rules = [];
      fixture.state.protection = CLASSIC_STRICT;
    }
    const candidate = pr({ mergeStateStatus: "BEHIND", reviews: approved });
    let armed = false;
    const calls: string[][] = [];
    _resetBaseProtectionMemo();
    _resetMergeQueueMemo();
    try {
      await pass(new Set(["o/r"]), new Set(["nleck"]), "nleck", {
        dir,
        gh: async (args) => {
          calls.push(args);
          if (args[1] === "graphql") {
            return JSON.stringify({
              data: {
                search: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [candidate],
                },
              },
            });
          }
          if (args[0] === "pr" && args[1] === "merge") {
            armed = true;
            return "";
          }
          if (args[0] === "pr" && args[1] === "view") {
            const value = JSON.parse(await fixture.gh(args));
            value.autoMergeRequest = armed ? {} : null;
            return JSON.stringify(value);
          }
          if (args[1]?.endsWith("/comments")) return "[]";
          // The arming route lists the base's rule types.
          if (args.includes('[.[] | .type] | join(",")')) {
            return classicOnly ? "" : "required_status_checks";
          }
          return await fixture.gh(args);
        },
      });
      const merge = calls.findIndex((args) =>
        args[0] === "pr" && args[1] === "merge"
      );
      const update = calls.findIndex((args) => args.includes("PUT"));
      assert(merge >= 0 && update > merge);
      assert(calls[merge]!.includes("--auto"));
      assert(
        calls.some((args) => args[0] === "issue" && args[1] === "comment"),
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

// Issue #5693: an approved PR is routed by `enableAutoMerge`, never armed
// blindly. These are the reads it makes of a base and a PR, in gh's shapes.
const NO_CLASSIC = JSON.stringify({
  protection: {
    enabled: false,
    required_status_checks: {
      enforcement_level: "off",
      contexts: [],
      checks: [],
    },
  },
  commit: { sha: "c".repeat(40) },
});

const strictRules = JSON.stringify([[{
  type: "required_status_checks",
  parameters: {
    strict_required_status_checks_policy: true,
    do_not_enforce_on_create: true,
    required_status_checks: [{ context: "gate" }],
  },
}]]);

function baseGh(
  { strict = false, behindBy = 0, changesRequested = false } = {},
) {
  const reviews = JSON.stringify([
    {
      author: { login: "nleck" },
      state: "APPROVED",
      submittedAt: "2026-12-01T00:00:00Z",
      commit: { oid: HEAD_SHA },
    },
    ...(changesRequested
      ? [{
        author: { login: "a-human" },
        state: "CHANGES_REQUESTED",
        submittedAt: "2026-12-02T00:00:00Z",
        commit: { oid: HEAD_SHA },
      }]
      : []),
  ]);
  return (args: string[]): Promise<string> | undefined => {
    const joined = args.join(" ");
    const reply = (text: string) => Promise.resolve(text);
    if (args[1] === "repos/o/r/rules/branches/Develop") {
      return reply(strict ? "required_status_checks" : "");
    }
    if (args[1] === "repos/o/r/rules/branches/Develop?per_page=100") {
      return reply(strict ? strictRules : "[[]]");
    }
    if (args[1] === "repos/o/r/branches/Develop") return reply(NO_CLASSIC);
    if (args[1] === "repos/o/r" && joined.includes(".default_branch")) {
      return reply("Develop");
    }
    if (args.includes(".behind_by")) return reply(String(behindBy));
    if (args[0] === "pr" && args[1] === "view") {
      if (joined.includes("--json reviews")) return reply(reviews);
      if (joined.includes("headRefOid,commits")) {
        return reply(
          JSON.stringify({ headSha: HEAD_SHA, committedDate: null }),
        );
      }
      if (joined.includes("baseRefName,headRefName,isCrossRepository")) {
        return reply(JSON.stringify({
          baseRefName: "Develop",
          headRefName: "dependabot/npm_and_yarn/x",
          isCrossRepository: false,
        }));
      }
      if (joined.includes(".baseRefName")) return reply("Develop");
    }
    if (args[0] === "api" && args[1] === "graphql") {
      if (joined.includes("statusCheckRollup") && joined.includes("n0:")) {
        return reply(JSON.stringify({
          data: {
            repository: {
              n0: {
                commits: {
                  nodes: [{
                    commit: {
                      oid: HEAD_SHA,
                      checkSuites: { nodes: [] },
                      statusCheckRollup: {
                        state: "SUCCESS",
                        contexts: {
                          nodes: [{
                            __typename: "CheckRun",
                            databaseId: 11,
                            name: "gate",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                          }],
                        },
                      },
                    },
                  }],
                },
              },
            },
          },
        }));
      }
      if (joined.includes("behindBy")) {
        return reply(JSON.stringify({
          data: {
            repository: {
              p0: {
                mergeable: "MERGEABLE",
                reviewDecision: "APPROVED",
                baseRef: { compare: { aheadBy: 1, behindBy } },
              },
            },
          },
        }));
      }
    }
    if (args[0] === "pr" && args[1] === "merge") return reply("");
    return undefined;
  };
}

const merges = (calls: string[][]) =>
  calls.filter((c) => c[0] === "pr" && c[1] === "merge");

async function inTempDir(run: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "dependabot-5693-" });
  try {
    await run(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("Dependabot upkeep arms native auto-merge on a strict base (Issue #5693)", () =>
  inTempDir(async (dir) => {
    const { calls, result } = await upkeep(
      [pr({ reviews: approved })],
      dir,
      undefined,
      { answer: baseGh({ strict: true }) },
    );
    assertEquals(result.upkeep, ["o/r#30 auto-merge armed (squash)"]);
    assertEquals(merges(calls), [[
      "pr",
      "merge",
      "30",
      "--repo",
      "o/r",
      "--auto",
      "--squash",
    ]]);
  }));

Deno.test("Dependabot upkeep arms, and keeps armed, on a base whose only visible rule is a merge queue or whose strict checks are classic (Issue #5693)", async () => {
  const base = baseGh();
  const queued = (args: string[]) =>
    args[1] === "repos/o/r/rules/branches/Develop"
      ? Promise.resolve("merge_queue")
      : args[1] === "graphql" &&
          args.join(" ").includes("REMOVED_FROM_MERGE_QUEUE_EVENT")
      ? Promise.resolve(JSON.stringify({
        data: {
          repository: {
            pullRequest: { headRefOid: HEAD_SHA, timelineItems: { nodes: [] } },
          },
        },
      }))
      : base(args);
  const classic = (args: string[]) =>
    args[1] === "repos/o/r/branches/Develop"
      ? Promise.resolve(JSON.stringify({
        protection: CLASSIC_STRICT,
        commit: { sha: "c".repeat(40) },
      }))
      : base(args);
  for (const answer of [queued, classic]) {
    await inTempDir(async (dir) => {
      const { calls, result } = await upkeep(
        [pr({ reviews: approved })],
        dir,
        undefined,
        { answer },
      );
      assertEquals(result.upkeep, ["o/r#30 auto-merge armed (squash)"]);
      assertEquals(merges(calls).map((c) => c.includes("--auto")), [true]);
    });
    await inTempDir(async (dir) => {
      const armed = pr({
        reviews: approved,
        autoMergeRequest: { enabledBy: { login: "nleck" } } as never,
      });
      const { calls } = await upkeep([armed], dir, undefined, { answer });
      assertEquals(merges(calls), []);
    });
  }
});

Deno.test("Dependabot upkeep merges a green, level PR directly, pinned to its head, on a base with no required checks (Issue #5693)", async () => {
  for (const squash of [true, false]) {
    await inTempDir(async (dir) => {
      const candidate = pr({ reviews: approved });
      candidate.repository.squashMergeAllowed = squash;
      const method = squash ? "squash" : "merge";
      const { calls, result } = await upkeep(
        [candidate],
        dir,
        undefined,
        { answer: baseGh() },
      );
      assertEquals(result.upkeep, [`o/r#30 merged directly (${method})`]);
      assertEquals(merges(calls), [[
        "pr",
        "merge",
        "30",
        "--repo",
        "o/r",
        `--${method}`,
        "--match-head-commit",
        HEAD_SHA,
      ]]);
      assertEquals(updateRequested(calls), false);
      assertEquals(result.ready, []);
    });
  }
});

Deno.test("Dependabot upkeep updates a behind PR once per head on a base with no required checks (Issue #5693)", () =>
  inTempDir(async (dir) => {
    // GitHub reports BEHIND only on strict bases, so the listing says CLEAN.
    const candidate = pr({ reviews: approved });
    const options = { answer: baseGh({ behindBy: 2 }) };
    const first = await upkeep([candidate], dir, undefined, options);
    assertEquals(first.result.upkeep, ["o/r#30 branch update requested"]);
    assertEquals(merges(first.calls), []);
    assertEquals(first.calls.filter((c) => c[3]?.endsWith("/update-branch")), [[
      "api",
      "--method",
      "PUT",
      "repos/o/r/pulls/30/update-branch",
      "-f",
      `expected_head_sha=${HEAD_SHA}`,
    ]]);
    const second = await upkeep([candidate], dir, undefined, options);
    assertEquals(second.result.upkeep, []);
    assertEquals(merges(second.calls), []);
    assertEquals(updateRequested(second.calls), false);
  }));

Deno.test("Dependabot upkeep holds a PR with a change request, records no failure and retries it (Issue #5693)", () =>
  inTempDir(async (dir) => {
    const candidate = pr({ reviews: approved });
    const held = { answer: baseGh({ changesRequested: true }) };
    const first = await upkeep([candidate], dir, undefined, held);
    assertEquals(first.result.upkeep, []);
    assertEquals(merges(first.calls), []);
    assertEquals(updateRequested(first.calls), false);
    await assertRejects(
      () => Deno.readTextFile(`${dir}/dependabot-failed.json`),
      Deno.errors.NotFound,
    );
    const next = await upkeep([candidate], dir, undefined, {
      answer: baseGh(),
    });
    assertEquals(next.result.upkeep, ["o/r#30 merged directly (squash)"]);
  }));

// Fails the reads `failing` picks; everything else answers as `baseGh`.
const failingGh = (failing: (args: string[]) => boolean, message: string) => {
  const gh = baseGh();
  return (args: string[]) =>
    failing(args) ? Promise.reject(new Error(message)) : gh(args);
};

Deno.test("Dependabot upkeep records no failure when a gated merge read fails closed, and merges on the next pass (Issue #5693)", async () => {
  const reads: [string, (args: string[]) => boolean][] = [
    ["reviews", (args) => args.join(" ").includes("--json reviews")],
    ["compare", (args) => args.includes(".behind_by")],
    ["default branch", (args) => args.join(" ").includes(".default_branch")],
  ];
  for (const [name, failing] of reads) {
    await inTempDir(async (dir) => {
      const candidate = pr({ reviews: approved });
      const first = await upkeep([candidate], dir, undefined, {
        answer: failingGh(failing, "HTTP 502"),
      });
      assert(first.calls.some(failing), `${name} was not read`);
      assertEquals(first.result.upkeep, [], name);
      assertEquals(merges(first.calls), [], name);
      await assertRejects(
        () => Deno.readTextFile(`${dir}/dependabot-failed.json`),
        Deno.errors.NotFound,
      );
      const next = await upkeep([candidate], dir, undefined, {
        answer: baseGh(),
      });
      assertEquals(next.result.upkeep, ["o/r#30 merged directly (squash)"]);
    });
  }
});

Deno.test("Dependabot upkeep records a refused merge and does not retry that head (Issue #5693)", () =>
  inTempDir(async (dir) => {
    // Built at run time so secret scanners do not flag the source.
    const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
    const candidate = pr({ reviews: approved });
    const first = await upkeep([candidate], dir, undefined, {
      answer: failingGh(
        (args) => args[0] === "pr" && args[1] === "merge",
        `Pull request is not mergeable for ${token}`,
      ),
    });
    assertEquals(first.result.upkeep.length, 1);
    assert(!first.result.upkeep[0]!.includes(token), first.result.upkeep[0]);
    assertStringIncludes(first.result.upkeep[0]!, "o/r#30 auto-merge failed:");
    assertStringIncludes(
      first.result.upkeep[0]!,
      "Pull request is not mergeable",
    );
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${dir}/dependabot-failed.json`)),
      { "o/r#30 auto-merge": HEAD_SHA },
    );
    const next = await upkeep([candidate], dir, undefined, {
      answer: baseGh(),
    });
    assertEquals(next.result.upkeep, []);
    assertEquals(merges(next.calls), []);
  }));

Deno.test("Dependabot upkeep logs a deferred read error with its cause and no token (Issue #5693)", () =>
  inTempDir(async (dir) => {
    // Built at run time so secret scanners do not flag the source.
    const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
    const logged: string[] = [];
    const { warn, error } = console;
    console.warn = console.error = (...args: unknown[]) => {
      logged.push(args.join(" "));
    };
    try {
      await upkeep([pr({ reviews: approved })], dir, undefined, {
        answer: failingGh(
          (args) => args.join(" ").includes("--json reviews"),
          `HTTP 502 for ${token}`,
        ),
      });
    } finally {
      console.warn = warn;
      console.error = error;
    }
    const output = logged.join("\n");
    assertStringIncludes(output, "o/r#30 auto-merge deferred:");
    assertStringIncludes(output, "HTTP 502 for");
    assert(!output.includes(token), output);
  }));

// run.sh runs the gate with these permissions and no others; the merge routing
// must work inside them.
Deno.test("the gate merges a Dependabot PR under run.sh's permissions (Issue #5693)", () =>
  inTempDir(async (dir) => {
    const gh = baseGh();
    const search = JSON.stringify({
      data: {
        search: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [pr({ reviews: approved })],
        },
      },
    });
    // Replies, keyed by the exact argument list the in-process fake answers.
    const recorded: [string[], string][] = [];
    await upkeep([pr({ reviews: approved })], `${dir}/record`, undefined, {
      answer: (args) => {
        const reply = gh(args);
        if (reply !== undefined) {
          reply.then((text) => recorded.push([args, text]));
        }
        return reply;
      },
    });
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(`${dir}/replies.json`, JSON.stringify(recorded));
    await Deno.writeTextFile(
      `${dir}/bin/gh`,
      `#!/usr/bin/env -S ${Deno.execPath()} run --allow-read --allow-write
const args = JSON.stringify(Deno.args);
await Deno.writeTextFile("${dir}/calls", args + "\\n", { append: true });
const known = JSON.parse(await Deno.readTextFile("${dir}/replies.json"))
  .find(([a]) => JSON.stringify(a) === args);
if (known) console.log(known[1]);
else if (Deno.args[1] === "graphql") console.log(${JSON.stringify(search)});
else console.log("[]");
`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${dir}/config.json`,
      JSON.stringify({ repos: ["o/r"], service_accounts: ["nleck"] }),
    );
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-run=gh,git",
        "--allow-read",
        "--allow-write",
        "--allow-env=HOME,XDG_STATE_HOME,GIT_COMMAND_TIMEOUT,GIT_MERGE_TIMEOUT,VIBE_AUDIT_DISABLED,GH_TOKEN,GIT_CONFIG_COUNT",
        "--no-prompt",
        new URL(
          "../../../.claude/skills/review-fleet-prs/scripts/gate.ts",
          import.meta.url,
        ).pathname,
        `--config=${dir}/config.json`,
        // run.sh resolves the state directory once and passes it, so the
        // gate's own permissions need no run access to vibecoder (#6365).
        `--state-dir=${dir}/state`,
        "--repo=o/r",
        "--reviewer=nleck",
      ],
      env: { PATH: `${dir}/bin:${Deno.env.get("PATH")}`, HOME: dir },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(out.stderr);
    assert(out.success, stderr);
    const result = JSON.parse(new TextDecoder().decode(out.stdout).trim());
    assertEquals(result.upkeep, ["o/r#30 merged directly (squash)"], stderr);
    assert(!stderr.includes("NotCapable"), stderr);
    assertStringIncludes(
      await Deno.readTextFile(`${dir}/calls`),
      `"--match-head-commit","${HEAD_SHA}"`,
    );
  }));

Deno.test("the gate's dry run claims neither an arming nor a merge (Issue #5693)", () =>
  inTempDir(async (dir) => {
    const search = JSON.stringify({
      data: {
        search: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [pr({ reviews: approved })],
        },
      },
    });
    await Deno.mkdir(`${dir}/bin`);
    await Deno.writeTextFile(
      `${dir}/bin/gh`,
      `#!/usr/bin/env -S ${Deno.execPath()} run
console.log(Deno.args[1] === "graphql" ? ${JSON.stringify(search)} : "[]");
`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${dir}/config.json`,
      JSON.stringify({ repos: ["o/r"], service_accounts: ["nleck"] }),
    );
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-all",
        "--no-prompt",
        new URL(
          "../../../.claude/skills/review-fleet-prs/scripts/gate.ts",
          import.meta.url,
        ).pathname,
        `--config=${dir}/config.json`,
        "--repo=o/r",
        "--reviewer=nleck",
        "--dry-run",
      ],
      env: { PATH: `${dir}/bin:${Deno.env.get("PATH")}`, HOME: dir },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(out.stderr);
    assert(out.success, stderr);
    assertEquals(
      JSON.parse(new TextDecoder().decode(out.stdout).trim()).upkeep,
      ["o/r#30 would arm or merge (squash) (dry run)"],
      stderr,
    );
  }));

// An armed listing entry, and gh's answer to the arming read.
const armedBy = (login: string) => {
  const state = { armed: true };
  const gh = baseGh();
  return {
    state,
    answer: (args: string[]) => {
      if (args.includes("autoMergeRequest,baseRefName")) {
        return Promise.resolve(JSON.stringify({
          autoMergeRequest: state.armed ? { enabledBy: { login } } : null,
          baseRefName: "Develop",
        }));
      }
      if (args.includes("--disable-auto")) {
        state.armed = false;
        return Promise.resolve("");
      }
      return gh(args);
    },
  };
};

Deno.test("Dependabot upkeep disarms the reviewer's own arming on a non-strict base and lands through the gate (Issue #5693)", () =>
  inTempDir(async (dir) => {
    const fake = armedBy("nleck");
    const candidate = pr({
      reviews: approved,
      autoMergeRequest: { enabledAt: "t" },
    });
    const { result } = await upkeep([candidate], dir, undefined, fake);
    assertEquals(fake.state.armed, false);
    assertEquals(result.upkeep, ["o/r#30 merged directly (squash)"]);
  }));

Deno.test("Dependabot upkeep leaves another account's arming alone (Issue #5693)", () =>
  inTempDir(async (dir) => {
    const fake = armedBy("a-human");
    const candidate = pr({
      reviews: approved,
      autoMergeRequest: { enabledAt: "t" },
    });
    const { calls, result } = await upkeep([candidate], dir, undefined, fake);
    assertEquals(fake.state.armed, true);
    assertEquals(result.upkeep, []);
    assertEquals(merges(calls), []);
  }));

// A strict base where `--auto` answers that the repo has auto-merge off, so
// the gated direct merge is taken.
const notEnabledGh = (
  opts: Parameters<typeof baseGh>[0],
  merge: () => Promise<string> = () => Promise.resolve(""),
) => {
  const gh = baseGh({ strict: true, ...opts });
  return (args: string[]) => {
    if (args[0] === "pr" && args[1] === "merge") {
      return args.includes("--auto")
        ? Promise.reject(new Error("Auto merge is not enabled on this repo"))
        : merge();
    }
    return gh(args);
  };
};

Deno.test("Dependabot upkeep records no failure for a held or unreadable gate after auto-merge is refused as not enabled (Issue #5693)", async () => {
  const level = notEnabledGh({});
  const cases = [
    notEnabledGh({ changesRequested: true }),
    (args: string[]) =>
      args.join(" ").includes("--json reviews")
        ? Promise.reject(new Error("HTTP 502"))
        : level(args),
  ];
  for (const answer of cases) {
    await inTempDir(async (dir) => {
      const { result } = await upkeep(
        [pr({ reviews: approved })],
        dir,
        undefined,
        { answer },
      );
      assertEquals(result.upkeep, []);
      await assertRejects(
        () => Deno.readTextFile(`${dir}/dependabot-failed.json`),
        Deno.errors.NotFound,
      );
    });
  }
});

Deno.test("Dependabot upkeep records a refused merge after auto-merge is refused as not enabled (Issue #5693)", () =>
  inTempDir(async (dir) => {
    const answer = notEnabledGh(
      {},
      () => Promise.reject(new Error("Pull request is not mergeable")),
    );
    const { result } = await upkeep(
      [pr({ reviews: approved })],
      dir,
      undefined,
      { answer },
    );
    assertStringIncludes(result.upkeep[0]!, "o/r#30 auto-merge failed:");
    assertStringIncludes(result.upkeep[0]!, "Pull request is not mergeable");
  }));
