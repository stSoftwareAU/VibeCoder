/**
 * GraphQL names an App by its bare slug, where the REST API and the worker's
 * author sets use `<slug>[bot]` (Issue #5861). Every raw GraphQL query that
 * reads who did something must return the worker's spelling, and must not take
 * a user of the same name for the App.
 */

import { assert, assertEquals } from "@std/assert";
import { fetchCommentBatch } from "../lib/comment_batch.ts";
import { prefetchFleetOpenPrs } from "../lib/fleet_pr_prefetch.ts";
import { searchOpenFleetPrs } from "../lib/fleet_pr_search.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { resolveLastIssueEditor } from "../lib/issue_edit_actor.ts";
import {
  fetchOpenPRsForFleet,
  wasLabelAddedByAllowedAuthor,
} from "../lib/issue_query.ts";
import { findOpenLinkedPR } from "../lib/pr_linkage.ts";
import {
  listOpenPrs,
  PR_MAINTENANCE_LIST_FIELDS,
} from "../lib/pr_maintenance.ts";
import {
  fetchTimelineBatch,
  wrapGhWithBatchedTimeline,
} from "../lib/timeline_batch.ts";
import { withTempDir } from "./support/agent_run_credential_fixtures.ts";
import {
  fakeGithubGraphQL,
  fakeGithubPrSearch,
} from "./support/github_graphql_fake.ts";

const REPO = "acme/widgets";
const BOT = "fleet-app[bot]";
/** A person whose login is the App's slug. */
const NAMESAKE = "fleet-app";
const AT = "2026-01-01T00:00:00Z";

/** The PR numbers both cached readers return after a prefetch for `author`. */
async function prefetched(prAuthor: string, author: string) {
  return await withTempDir(async (dir) => {
    const cache = new IssueCache(dir, 600);
    // GitHub's search matches either spelling; the worker must do the telling
    // apart, so answer the search with the PR whichever way it was asked.
    const fake = fakeGithubPrSearch([{
      repo: REPO,
      number: 1,
      author: prAuthor,
    }]);
    await prefetchFleetOpenPrs({
      repos: [REPO],
      guardAuthors: [author],
      maintenanceAuthors: [author],
      cache,
      ghCommandFn: (args) =>
        fake.gh(
          args.map((a) => a.startsWith("q=") ? `${a} author:${prAuthor}` : a),
        ),
    });
    const uncached = () => {
      throw new Error("the prefetched listing was not used");
    };
    const guard = await fetchOpenPRsForFleet(REPO, [author], cache, uncached);
    const maintenance = await listOpenPrs(
      REPO,
      [author],
      PR_MAINTENANCE_LIST_FIELDS,
      uncached,
      cache,
    );
    return {
      guard: guard.map((pr) => pr.number),
      maintenance: maintenance.map((pr) => [pr.number, pr.author?.login]),
    };
  });
}

Deno.test("graphql app login - the prefetch serves an App's own PRs to the guard and to maintenance (Issue #5861)", async () => {
  assertEquals(await prefetched(BOT, BOT), {
    guard: [1],
    maintenance: [[1, BOT]],
  });
});

Deno.test("graphql app login - the prefetch does not take a user for the App, or the App for a user (Issue #5861)", async () => {
  const none = { guard: [], maintenance: [] };
  assertEquals(await prefetched(NAMESAKE, BOT), none);
  assertEquals(await prefetched(BOT, NAMESAKE), none);
  assertEquals(await prefetched(NAMESAKE, NAMESAKE), {
    guard: [1],
    maintenance: [[1, NAMESAKE]],
  });
});

Deno.test("graphql app login - search authors of PRs, comments and reviews are all translated (Issue #5861)", async () => {
  const talk = [
    { author: BOT, body: "a" },
    { author: NAMESAKE, body: "b" },
  ];
  const found = await searchOpenFleetPrs({
    owner: "acme",
    authors: ["dependabot[bot]"],
    ghCommandFn: fakeGithubPrSearch([{
      repo: REPO,
      number: 1,
      author: "dependabot[bot]",
      comments: talk,
      reviews: talk,
    }]).gh,
  });
  assert(found.ok);
  const pr = found.prs[0]!;
  assertEquals(pr.author, "dependabot[bot]");
  for (const said of [pr.comments, pr.reviews]) {
    assertEquals(said.map((c) => c.author?.login), [BOT, NAMESAKE]);
  }
});

Deno.test("graphql app login - batched comments name the App as the REST path does (Issue #5861)", async () => {
  const comment = { databaseId: 1, body: "x", createdAt: AT };
  const { gh } = fakeGithubGraphQL({
    owner: "acme",
    name: "widgets",
    issues: {
      7: {
        comments: [
          { ...comment, author: BOT },
          { ...comment, author: NAMESAKE },
        ],
      },
    },
  });
  const batch = await fetchCommentBatch(REPO, [7], gh);
  assertEquals(batch.comments.get(7)?.map((c) => c.author), [BOT, NAMESAKE]);
});

Deno.test("graphql app login - a label is trusted for the App only when the App added it (Issue #5861)", async () => {
  const allowed = async (actor: string, trusted: string) => {
    const { gh } = fakeGithubGraphQL({
      owner: "acme",
      name: "widgets",
      issues: {
        7: { labelEvents: [{ label: "work-on", actor, createdAt: AT }] },
      },
    });
    const batch = await fetchTimelineBatch(REPO, [7], gh);
    assert(batch.ok);
    return await wasLabelAddedByAllowedAuthor(
      REPO,
      7,
      "work-on",
      [trusted],
      wrapGhWithBatchedTimeline(gh, batch.events),
    );
  };
  assertEquals(await allowed(BOT, BOT), true);
  assertEquals(await allowed(NAMESAKE, BOT), false);
  assertEquals(await allowed(BOT, NAMESAKE), false);
});

/** Answer one GraphQL read, giving `__typename` only when it is asked for. */
function answering(build: (actor: (login: string) => unknown) => unknown) {
  return (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "view") {
      return Promise.resolve('{"state":"OPEN"}');
    }
    if (args[0] === "pr") return Promise.resolve("[]");
    const query = args.find((a) => a.startsWith("query=")) ?? "";
    const actor = (login: string) => ({
      login: login.replace("[bot]", ""),
      ...(/\b(author|editor|actor) ?\{ ?__typename/.test(query)
        ? { __typename: login.endsWith("[bot]") ? "Bot" : "User" }
        : {}),
    });
    return Promise.resolve(
      JSON.stringify({ data: { repository: { issue: build(actor) } } }),
    );
  };
}

Deno.test("graphql app login - edits and renames by the App are attributed to it (Issue #5861)", async () => {
  for (const includeDiff of [false, true]) {
    const lookup = await resolveLastIssueEditor(
      REPO,
      7,
      answering((actor) => ({
        userContentEdits: {
          totalCount: 2,
          nodes: [
            { editedAt: "2026-01-04T00:00:00Z", editor: actor(BOT) },
            { editedAt: "2026-01-03T00:00:00Z", editor: actor(NAMESAKE) },
          ],
        },
        timelineItems: {
          totalCount: 1,
          nodes: [{ createdAt: "2026-01-02T00:00:00Z", actor: actor(BOT) }],
        },
      })),
      { includeDiff },
    );
    assert(lookup.ok);
    assertEquals(lookup.actors.map((a) => a.login), [BOT, NAMESAKE, BOT]);
  }
});

Deno.test("graphql app login - the App's own pull request comment links the PR, a namesake's does not (Issue #5861)", async () => {
  const linked = (author: string) =>
    findOpenLinkedPR(
      REPO,
      7,
      answering((actor) => ({
        comments: {
          nodes: [{
            author: actor(author),
            body: "Pull request https://github.com/acme/widgets/pull/9 has " +
              "been created to address this issue.",
          }],
        },
      })),
      undefined,
      BOT,
    );
  assertEquals((await linked(BOT))?.number, 9);
  assertEquals(await linked(NAMESAKE), null);
});
