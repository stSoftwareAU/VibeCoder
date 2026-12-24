/**
 * Concurrent claim idempotence for a self-heal issue (Issue #5726).
 *
 * Two hosts race `claimIssue` on the same issue at the same time, against one
 * shared fake of the GitHub thread. Both read the same history, so both reach
 * the same self-heal verdict (`decompose`). The existing claim lock must let
 * exactly one of them through, and the loser must leave no claim behind, so
 * only one host ever runs the hand-off. That a second hand-off is then refused
 * is pinned in `self_heal_completion_5726_test.ts`.
 *
 * The race is made certain with two rendezvous, never sleeps: both hosts pass
 * the pre-claim checks before either posts its lock, and both have posted
 * before either re-reads. This test pins the existing claim lock; it passes on
 * the base branch too.
 *
 * Australian English throughout (behaviour, organisation).
 */

import { assertEquals } from "@std/assert";
import { CLAIM_MARKER_PREFIX, claimIssue } from "../lib/claim_issue.ts";
import {
  formatAttemptBlock,
  type ReleaseAttempt,
} from "../lib/heartbeat_storage.ts";
import { decideSelfHealFromThread } from "../lib/self_heal_recovery.ts";
import { createRendezvous } from "./support/rendezvous.ts";

const REPO = "stSoftwareAU/VibeCoder";
const ISSUE = 5726;
const BOT = "vibe-coder-bot";
const HOSTS = { alpha: "vibe-alpha", beta: "vibe-beta" } as const;
const FLEET = [BOT, ...Object.values(HOSTS)];
const FP = "0123456789ab";

interface FakeComment {
  id: number;
  body: string;
  created_at: string;
  author: string;
}

/** One shared issue thread both hosts talk to through `gh`. */
function sharedThread() {
  let nextId = 1;
  let tick = 0;
  // Both hosts post their lock only once both have passed the pre-claim checks.
  const bothReadyToPost = createRendezvous(2);
  const assignees = new Set<string>();
  const comments: FakeComment[] = [];
  const post = (body: string, author = BOT) => {
    comments.push({
      id: nextId++,
      body,
      // The code compares stamps with the real clock, so share it.
      created_at: new Date(Date.now() + tick++).toISOString(),
      author,
    });
  };
  post(`released\n${
    formatAttemptBlock({
      total: 2,
      attempts: [FP, FP].map((fp): ReleaseAttempt => ({
        epoch: 0,
        host: "h",
        text: `no PR (\`timeout\`, phase \`execute\`) work=${fp}`,
      })),
    })
  }`);
  const unknown: string[][] = [];
  /** `gh` as one host, authenticated as `login`. */
  const ghAs = (login: string) => (args: string[]): Promise<string> => {
    const [a0, a1] = args;
    if (a0 === "issue" && a1 === "view") {
      const jq = args.includes("--jq") ? args[args.indexOf("--jq") + 1]! : "";
      if (jq === ".state") return Promise.resolve("OPEN");
      if (jq.includes("assignees")) {
        return Promise.resolve(JSON.stringify([...assignees]));
      }
      if (jq.includes("labels")) return Promise.resolve("[]");
      return Promise.resolve(
        JSON.stringify({ state: "OPEN", labels: [], assignees: [] }),
      );
    }
    if (a0 === "issue" && a1 === "edit") {
      if (args.includes("--add-assignee")) assignees.add(login);
      if (args.includes("--remove-assignee")) assignees.delete(login);
      return Promise.resolve("");
    }
    if (a0 === "issue" && a1 === "comment") {
      return bothReadyToPost.arrive().then(() => {
        post(args[args.indexOf("--body") + 1]!, login);
        return "";
      });
    }
    if (a0 === "api" && args.includes("DELETE")) {
      const id = Number(
        args.find((x) => /comments\/\d+$/.test(x))!
          .split("/").at(-1),
      );
      const at = comments.findIndex((c) => c.id === id);
      if (at >= 0) comments.splice(at, 1);
      return Promise.resolve("");
    }
    if (a0 === "api" && /issues\/\d+\/comments(\?.*)?$/.test(a1 ?? "")) {
      const jq = args[args.indexOf("--jq") + 1] ?? "";
      const own = /contains\("(CLAIM_LOCK:[^"]+)"\)/.exec(jq)?.[1];
      if (own) {
        const mine = comments.find((c) => c.body.includes(`${own} -->`));
        return Promise.resolve(mine ? String(mine.id) : "");
      }
      return Promise.resolve(JSON.stringify(
        comments.filter((c) => c.body.includes(CLAIM_MARKER_PREFIX)),
      ));
    }
    // The won claim's live fleet-PR re-check: no open PR anywhere.
    if (a0 === "pr" && a1 === "list") return Promise.resolve("[]");
    unknown.push(args);
    return Promise.resolve("[]");
  };
  return { ghAs, comments, assignees, unknown };
}

const decide = (comments: FakeComment[]) =>
  decideSelfHealFromThread({
    labels: ["work-on"],
    comments: comments.map((c) => ({
      body: c.body,
      author: { login: c.author },
    })),
    fleetAuthors: FLEET,
    analysisOnly: false,
    issueTitle: "T",
    issueBody: "plain body",
    branchCriteria: null,
  });

Deno.test("self-heal #5726 - two hosts racing one decompose claim: exactly one wins", async () => {
  const thread = sharedThread();
  // The post-claim pause: both have posted before either re-reads.
  const bothPosted = createRendezvous(2);
  const sleepFn = async () => {
    await bothPosted.arrive();
  };
  // Both hosts read the same history and reach the same verdict.
  const before = decide(thread.comments);
  assertEquals(before.action, "decompose");

  const claim = (workerId: keyof typeof HOSTS) =>
    claimIssue({
      repo: REPO,
      issueNumber: ISSUE,
      githubUser: HOSTS[workerId],
      workerId,
      hostname: workerId,
      fleetAuthors: FLEET,
      sleepFn,
      ghCommandFn: thread.ghAs(HOSTS[workerId]),
    });
  const [alpha, beta] = await Promise.all([claim("alpha"), claim("beta")]);
  assertEquals(alpha.ok && beta.ok, true);
  const won = [alpha, beta].filter((r) => r.ok && r.value.claimed);
  assertEquals(won.length, 1, "exactly one host holds the claim");
  // A genuine race: both posted a lock, and the loser lost on the lock, not
  // on a pre-claim check that saw the winner already there.
  const lost = [alpha, beta].find((r) => r.ok && !r.value.claimed);
  assertEquals(lost?.ok && lost.value.reason, "race_lost");
  // The loser left no claim comment behind: one CLAIM_LOCK remains.
  const locks = thread.comments.filter((c) =>
    c.body.includes(CLAIM_MARKER_PREFIX)
  );
  assertEquals(locks.length, 1);
  // The winner is the sole assignee and owns the one remaining lock.
  const winner = alpha.ok && alpha.value.claimed ? "alpha" : "beta";
  assertEquals([...thread.assignees], [HOSTS[winner]]);
  assertEquals(locks[0]!.author, HOSTS[winner]);
  assertEquals(thread.unknown, [], "every gh call was modelled");
});
