/** Competing production updater lanes with independent host-local stores (#4943). */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { updateBranch } from "../../../.claude/skills/review-fleet-prs/scripts/branch_update.ts";
import { runRefreshHost } from "./support/base_refresh_host.ts";
import { fix } from "../commands/fleet_pr_babysitter.ts";
import {
  AUTHOR,
  BASE,
  BASE_SHA,
  FakeFleet,
  headOf,
  movedHeadOf,
  nowSeconds,
  readyPr,
  REPO,
} from "./support/base_refresh_fleet.ts";

import { requestReadyBranchUpdate } from "../lib/required_branch_checks_4613.ts";

const noSleep = async () => {};

/** Separate host-local audit/state directories; only GitHub is shared. */
async function withHosts(
  body: (hosts: { reviewer: string; babysitter: string }) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "refresh_hosts_4943_" });
  const hosts = {
    reviewer: `${root}/reviewer-host`,
    babysitter: `${root}/babysitter-host`,
  };
  await Promise.all(Object.values(hosts).map((dir) => Deno.mkdir(dir)));
  try {
    await body(hosts);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function reviewer(fleet: FakeFleet, host: string, number: number) {
  return updateBranch(
    {
      repo: REPO,
      number,
      headSha: fleet.prs.get(number)!.headRefOid,
      baseRefName: BASE,
    },
    fleet.gh,
    { fleetAuthors: [AUTHOR] },
    undefined,
    { auditDir: host, runId: `reviewer-${number}` },
    noSleep,
  );
}

async function babysitter(
  fleet: FakeFleet,
  host: string,
  number: number,
): Promise<void> {
  const initial = JSON.parse(
    await fleet.gh([
      "pr",
      "view",
      String(number),
      "--json",
      "statusCheckRollup",
    ]),
  );
  await fix(
    REPO,
    initial,
    [AUTHOR],
    AUTHOR,
    { appId: "1", installationId: "1", privateKeyPath: "/unused" },
    "/unused",
    fleet.gh,
    noSleep,
    3,
    { stateDir: host },
  );
}

function publishedFleet() {
  const fleet = new FakeFleet([
    readyPr(10),
    readyPr(11),
    readyPr(12, {
      reviewDecision: "REVIEW_REQUIRED",
    }),
  ]);
  return fleet;
}

for (
  const [winner, pending] of [
    ["reviewer", false],
    ["babysitter", false],
    ["reviewer", true],
    ["babysitter", true],
  ] as const
) {
  Deno.test(`production reviewer and babysitter hosts compete: validation controls refresh ownership (${winner} wins, delayed contender, validation ${pending ? "pending" : "ready"})`, async () => {
    await withHosts(async (hosts) => {
      const fleet = publishedFleet();
      // Hold the losing host's verification snapshot until the winner finishes.
      // A second lock acquisition must not lose to that pending contender.
      const firstPublished = Promise.withResolvers<void>();
      const published = Promise.withResolvers<void>();
      const snapshots = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      let first: string | undefined;
      let publications = 0;
      let reads = 0;
      const ghFor = (lane: string) => async (args: string[]) => {
        const body = args[args.indexOf("--body") + 1] ?? "";
        if (
          args[0] === "issue" &&
          body.startsWith("<!-- BASE_REFRESH_LOCK_4613:")
        ) {
          if (lane !== winner && publications === 0) {
            await firstPublished.promise;
          }
          first ??= lane;
          const response = await fleet.gh(args);
          firstPublished.resolve();
          if (++publications === 2) published.resolve();
          await published.promise;
          return response;
        }
        const response = await fleet.gh(args);
        if (
          pending && lane === winner && publications === 2 &&
          args[0] === "api" &&
          /^repos\/owner\/repo\/pulls\/\d+$/.test(args[1] ?? "")
        ) {
          return JSON.stringify({ ...JSON.parse(response), mergeable: null });
        }
        if (
          args[1]?.includes("/comments?") &&
          args.at(-1)?.includes("BASE_REFRESH_LOCK_4613") &&
          publications === 2
        ) {
          const snapshot = JSON.parse(response);
          if (
            snapshot.some((row: { body: string }) =>
              row.body.startsWith("<!-- BASE_REFRESH_LOCK_4613:")
            )
          ) {
            if (++reads === 2) snapshots.resolve();
            await snapshots.promise;
            if (lane !== first) await finished.promise;
          }
        }
        return response;
      };
      const run = async (lane: "reviewer" | "babysitter", number: number) => {
        try {
          return await runRefreshHost(lane, hosts[lane], number, ghFor(lane));
        } finally {
          if (lane === first) finished.resolve();
        }
      };
      const replies = await Promise.all([
        run("reviewer", 10),
        run("babysitter", 11),
      ]);

      if (pending) {
        assertEquals(fleet.prs.get(10)!.headRefOid, headOf(10));
        assertEquals(fleet.prs.get(11)!.headRefOid, headOf(11));
        const reply = replies[winner === "reviewer" ? 0 : 1]!;
        const refusal = reply.result && !reply.result.updated
          ? reply.result.error
          : reply.messages.join("\n");
        assertEquals(
          fleet.ownerPrs(),
          [],
          "failed validation must release its owner",
        );
        assertStringIncludes(
          refusal,
          "PR test merge is still being computed",
        );
        assertEquals(
          fleet.comments.filter((row) =>
            row.body.startsWith("<!-- BASE_REFRESH_LOCK_4613:")
          ).length,
          0,
        );
        const next = winner === "reviewer" ? 11 : 10;
        assertEquals(
          (await reviewer(fleet, hosts.reviewer, next)).updated,
          true,
        );
        assertEquals(fleet.prs.get(next)!.headRefOid, movedHeadOf(next));
        assertEquals(fleet.ownerPrs(), [next]);
        return;
      }
      const refreshed = [10, 11].filter((number) =>
        fleet.prs.get(number)!.headRefOid !== headOf(number)
      );
      assertEquals(
        refreshed.length,
        1,
        JSON.stringify({ first, replies, comments: fleet.comments }),
      );
      const selected = refreshed[0]!;
      assertEquals(selected, winner === "reviewer" ? 10 : 11);
      const reviewerReply = replies[0]!.result;
      assert(reviewerReply);
      assertEquals(reviewerReply.updated, winner === "reviewer");
      if (!reviewerReply.updated) {
        assertStringIncludes(
          reviewerReply.error,
          "Could not acquire shared refresh lock",
        );
      }
      assertEquals(
        fleet.comments.filter((row) =>
          row.body.startsWith("<!-- BASE_REFRESH_LOCK_4613:")
        ).length,
        0,
      );
      assertEquals(fleet.parents.get(movedHeadOf(selected)), [
        headOf(selected),
        BASE_SHA,
      ]);
      assertEquals(
        fleet.gate.has(movedHeadOf(selected)),
        false,
        "refresh must await new CI",
      );
      const waiting = selected === 10 ? 11 : 10;
      const waitingHead = fleet.prs.get(waiting)!.headRefOid;
      const refusal = await reviewer(fleet, hosts.reviewer, waiting);
      assertEquals(refusal.updated, false);
      if (!refusal.updated) {
        assertStringIncludes(
          refusal.error,
          `base refresh owned by ${REPO}#${selected}`,
        );
      }
      await babysitter(fleet, hosts.babysitter, waiting);
      await reviewer(fleet, hosts.reviewer, 12);
      await babysitter(fleet, hosts.babysitter, 12);
      assertEquals(fleet.prs.get(waiting)!.headRefOid, waitingHead);
      assertEquals(fleet.prs.get(12)!.headRefOid, headOf(12));
      assertEquals(fleet.ownerPrs(), [selected]);
    });
  });
}

Deno.test("both production updater paths leave an unreviewed behind-only PR untouched when the strict base has no owner", async () => {
  await withHosts(async (hosts) => {
    const fleet = publishedFleet();
    const result = await reviewer(fleet, hosts.reviewer, 12);
    assertEquals(result.updated, false);
    if (!result.updated) {
      assertStringIncludes(result.error, "PR no longer ready");
    }
    await babysitter(fleet, hosts.babysitter, 12);
    assertEquals(fleet.prs.get(12)!.headRefOid, headOf(12));
    assertEquals(fleet.parents.has(movedHeadOf(12)), false);
    assertEquals(fleet.ownerPrs(), []);
  });
});

Deno.test("a human push during refreshed-head validation retains the owner and cannot reuse the previous head's green CI or approval", async () => {
  await withHosts(async (hosts) => {
    const fleet = publishedFleet();
    assertEquals((await reviewer(fleet, hosts.reviewer, 10)).updated, true);
    const refreshedHead = fleet.prs.get(10)!.headRefOid;
    const humanHead = "f".repeat(40);
    const selected = fleet.prs.get(10)!;
    // A human adds a commit while CI is validating the branch refresh.
    selected.headRefOid = humanHead;
    selected.mergeStateStatus = "BEHIND";
    selected.reviewDecision = "REVIEW_REQUIRED";
    fleet.parents.set(humanHead, [refreshedHead]);
    // The old refresh succeeding cannot validate the newer human commit.
    fleet.gate.set(refreshedHead, "success");
    const next = await reviewer(fleet, hosts.reviewer, 11);
    assertEquals(next.updated, false);
    if (!next.updated) {
      assertStringIncludes(next.error, `base refresh owned by ${REPO}#10`);
    }
    await babysitter(fleet, hosts.babysitter, 10);
    assertEquals(fleet.prs.get(10)!.headRefOid, humanHead);
    assertEquals(fleet.prs.get(11)!.headRefOid, headOf(11));
    assertEquals(fleet.parents.get(humanHead), [refreshedHead]);
    fleet.gate.set(humanHead, "success");
    assertEquals(
      (await reviewer(fleet, hosts.reviewer, 10)).updated,
      false,
      "current-head CI alone does not replace approval",
    );
    assertEquals(fleet.ownerPrs(), [10]);
    // A terminal failure on the actual human head releases this validation,
    // allowing the next reviewed candidate to progress.
    fleet.gate.set(humanHead, "failure");
    await babysitter(fleet, hosts.babysitter, 11);
    assertEquals(fleet.prs.get(11)!.headRefOid, movedHeadOf(11));
    assertEquals(fleet.ownerPrs(), [11]);
  });
});

for (const outcome of ["failure", "MERGED", "CLOSED"] as const) {
  Deno.test(`production updater reconciles selected PR ${outcome} and advances the next eligible PR`, async () => {
    await withHosts(async (hosts) => {
      const fleet = publishedFleet();
      assertEquals((await reviewer(fleet, hosts.reviewer, 10)).updated, true);
      const selectedHead = fleet.prs.get(10)!.headRefOid;
      // Pending CI retains ownership and blocks a competing host first.
      await babysitter(fleet, hosts.babysitter, 11);
      assertEquals(fleet.prs.get(11)!.headRefOid, headOf(11));
      if (outcome === "failure") fleet.gate.set(selectedHead, "failure");
      else fleet.prs.get(10)!.state = outcome;
      await babysitter(fleet, hosts.babysitter, 11);
      assertEquals(fleet.prs.get(11)!.headRefOid, movedHeadOf(11));
      assertEquals(fleet.parents.get(movedHeadOf(11)), [headOf(11), BASE_SHA]);
      assertEquals(fleet.ownerPrs(), [11]);
      assertEquals(fleet.prs.get(12)!.headRefOid, headOf(12));
    });
  });
}

Deno.test("a crashed host's owner blocks competitors until its bounded expiry, then the next host progresses", async () => {
  await withHosts(async (hosts) => {
    const fleet = publishedFleet();
    fleet.seedOwner(10, headOf(10), "crashed-host", nowSeconds() + 3600);
    await babysitter(fleet, hosts.babysitter, 11);
    assertEquals(fleet.prs.get(11)!.headRefOid, headOf(11));
    const owner = fleet.comments.find((row) =>
      row.body.startsWith("<!-- BASE_REFRESH_OWNER_4613:")
    )!;
    assert(owner);
    // Model the record after its deadline has passed, without a real sleep.
    owner.body = owner.body.replace(/:\d+ -->$/, `:${nowSeconds() - 1} -->`);
    assertEquals((await reviewer(fleet, hosts.reviewer, 11)).updated, true);
    assertEquals(fleet.prs.get(11)!.headRefOid, movedHeadOf(11));
    assertEquals(fleet.ownerPrs(), [11]);
  });
});

Deno.test("a base advance while selected CI is pending does not let another production host cancel that validation", async () => {
  await withHosts(async (hosts) => {
    const fleet = publishedFleet();
    assertEquals((await reviewer(fleet, hosts.reviewer, 10)).updated, true);
    const selectedHead = fleet.prs.get(10)!.headRefOid;
    fleet.baseSha = "9".repeat(40);
    fleet.prs.get(10)!.mergeStateStatus = "BEHIND";
    await babysitter(fleet, hosts.babysitter, 11);
    assertEquals((await reviewer(fleet, hosts.reviewer, 10)).updated, false);
    assertEquals(fleet.prs.get(10)!.headRefOid, selectedHead);
    assertEquals(fleet.prs.get(11)!.headRefOid, headOf(11));
    assertEquals(fleet.parents.get(selectedHead), [headOf(10), BASE_SHA]);
    assertEquals(fleet.ownerPrs(), [10]);
  });
});

for (const failure of ["pending", "checks", "update"] as const) {
  for (const status of [404, 500]) {
    Deno.test(`owner cleanup HTTP ${status} preserves ${failure} refusal`, async () => {
      const fleet = publishedFleet();
      const token = "ghp_" + "x".repeat(36);
      const warnings: string[] = [];
      const warn = console.warn;
      console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
      const gh = async (args: string[]) => {
        const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
        if (args.includes("DELETE")) {
          const id = Number(endpoint.split("/").at(-1));
          const index = fleet.comments.findIndex((row) =>
            row.id === id &&
            row.body.startsWith("<!-- BASE_REFRESH_OWNER_4613:")
          );
          if (index >= 0) {
            // Another host reconciles the record before this attempt releases it.
            if (status === 404) fleet.comments.splice(index, 1);
            throw new Error(
              `gh: ${
                status === 404 ? "Not Found" : "Internal Server Error"
              } (HTTP ${status}) token=${token}`,
            );
          }
        }
        if (failure === "update" && args.includes("PUT")) {
          throw new Error("HTTP 422: head changed before update-branch");
        }
        const response = await fleet.gh(args);
        if (failure === "pending" && endpoint === `repos/${REPO}/pulls/10`) {
          return JSON.stringify({ ...JSON.parse(response), mergeable: null });
        }
        return response;
      };
      if (failure === "checks") fleet.gate.set(headOf(10), "failure");
      try {
        const result = await requestReadyBranchUpdate(
          REPO,
          10,
          gh,
          BASE,
          headOf(10),
          noSleep,
          { fleetAuthors: [AUTHOR] },
          "review-test",
        );
        assert(!result.ok);
        assertStringIncludes(
          result.error.message,
          {
            pending: "PR test merge is still being computed",
            checks: "required current-head checks have not passed",
            update: "head changed before update-branch",
          }[failure],
        );
        assertEquals(fleet.prs.get(10)!.headRefOid, headOf(10));
        assertEquals(fleet.ownerPrs(), status === 404 ? [] : [10]);
        if (status === 500) {
          assertStringIncludes(warnings.join("\n"), "Internal Server Error");
          assertEquals(
            warnings.join("\n").includes(
              "ghp_abcdefghijklmnopqrstuvwxyz1234567890",
            ),
            false,
          );
        }
      } finally {
        console.warn = warn;
      }
      if (status === 404) {
        const next = await requestReadyBranchUpdate(
          REPO,
          11,
          fleet.gh,
          BASE,
          headOf(11),
          noSleep,
          { fleetAuthors: [AUTHOR] },
          "review-test",
        );
        assertEquals(next.ok, true);
        assertEquals(fleet.prs.get(11)!.headRefOid, movedHeadOf(11));
      }
    });
  }
}
