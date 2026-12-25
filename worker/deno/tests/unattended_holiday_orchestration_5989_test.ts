/**
 * Two unattended weeks through the real worker loop (Issue #5989).
 *
 * `unattended_holiday_completion_5972_test.ts` checks the worker's decisions
 * one at a time. This drives them together: `runCoreLoop` claims approved
 * issues, and the production CI-fix, review-feedback, abandon-and-restart,
 * auto-merge and close-out lanes carry each one to a merged, reviewed, green
 * pull request, or to a recorded reason it cannot get there. See
 * `support/holiday_fleet.ts` for what is real and what is faked.
 *
 * The second test restarts a run whose credential could not be renewed.
 * Isolation refusal, a missing runtime, over-wide mints and revocation are
 * already covered by the #5972, #5849 and #5879 suites.
 *
 * No network, no credentials, no wall-clock sleeps.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  FLEET_LOGIN,
  holidayFleet,
  HolidayGitHub,
  hubJson,
  hubPrEvidence,
  OWNER_LOGIN,
  type Script,
} from "./support/holiday_fleet.ts";
import { collectOutstandingIssues } from "../lib/completion_census.ts";
import { collectIssueCompletions } from "../lib/issue_completion_metrics.ts";
import { buildPrCompletionReport } from "../lib/pr_completion_report.ts";
import {
  adminRepairBlockerComment,
  adminRepairBlockerIsCurrent,
  FINDING_STEP_KIND,
  parseAdminRepairBlocker,
  type RecordedAdminRepairBlocker,
  repairAdminOnlyFinding,
  RepoAdminBlockedError,
} from "../lib/admin_only_finding.ts";
import {
  productionRunReadTokenMinter,
  productionRunTokenMinter,
  revokeInstallationToken,
  startRunCredential,
} from "../lib/agent_run_credential.ts";
import {
  APP_ID,
  FakeClock,
  FakeGitHub as FakeTokenService,
  HOUR,
  INSTALLATION_ID,
  keyFile,
  MINUTE,
  readOrUndefined,
  settle,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";
import type { HardenRepoOutcome } from "../lib/repo_settings_harden.ts";

const APP = "acme/app";
const LIB = "acme/lib";
const START = "2026-12-21T00:00:00Z";
const HOLIDAY_MS = 14 * 24 * 3_600_000;

/** Issue numbers by what goes wrong with them. */
const PLAIN = 1;
const CRASHES = 2;
const RED_ONCE = 3;
const REVIEWED_TWICE = 4;
const CONFLICTS = 5;
const FALLS_BEHIND = 6;
const DEPENDS = 7;
const ADMIN_ONLY = 8;
const NEVER_GREEN = 9;
const OUTSIDE_WAIT = 10;
const UNAPPROVED = 11;

const ADMIN_BODY =
  "<!-- finding-id: BP-REPO-SECRET-SCANNING-OFF -->\n\n## Suggested fix\n\n" +
  "Repository admin action — the worker cannot change repository settings.";

/** The admin repair as issue work runs it, with a token that lacks admin. */
function adminRepair(hub: HolidayGitHub, sentWrites: string[]) {
  const planned: HardenRepoOutcome = {
    results: [{
      step: {
        kind: FINDING_STEP_KIND["BP-REPO-SECRET-SCANNING-OFF"]!,
        title: "Enable secret scanning",
        method: "PATCH",
        endpoint: `repos/${APP}`,
      },
      status: "planned",
    }],
    verifiedFindings: Object.keys(FINDING_STEP_KIND),
    coordinates: [],
    referenceCount: 0,
    templateReferenceCount: 0,
    unreadable: [],
  };
  const permissions = { admin: false, maintain: false, push: true, pull: true };
  return async (issue: { repo: string; number: number; body: string }) => {
    const { comments } = hub.issue(issue.repo, issue.number);
    const knownBlockers = comments.filter((c) =>
      c.author === FLEET_LOGIN &&
      adminRepairBlockerIsCurrent(c.at, hub.nowMs)
    ).map((c) => parseAdminRepairBlocker(c.body))
      .filter((b): b is RecordedAdminRepairBlocker => b !== null);
    const result = await repairAdminOnlyFinding(issue.repo, issue.body, {
      harden: (_repo, _kinds, apply) => {
        if (apply) sentWrites.push(issue.repo);
        return Promise.resolve(planned);
      },
      readGitHub: () => Promise.resolve({ ok: true, value: { permissions } }),
      knownBlockers,
    });
    if (result.ok) return { success: true };
    assert(result.error instanceof RepoAdminBlockedError);
    if (!result.error.unchanged) {
      await hub.gh([
        "issue",
        "comment",
        String(issue.number),
        "--repo",
        issue.repo,
        "--body",
        adminRepairBlockerComment(result.error.blocker),
      ]);
    }
    // As the issue worker reports it: the first refusal is a failed run, an
    // unchanged one a skip that cools down on the ladder.
    return result.error.unchanged
      ? { success: false, skipped: true, failureKind: "non_transient" as const }
      : { success: false };
  };
}

function world() {
  const sentWrites: string[] = [];
  const scripts = new Map<string, Script>([
    [`${APP}#${CRASHES}`, { diesAfterCheckpoint: 1 }],
    [`${APP}#${RED_ONCE}`, { ci: ["red", "green"] }],
    [`${APP}#${REVIEWED_TWICE}`, {
      review: ["changes", "changes", "approve"],
      feedbackChanges: [false, true],
    }],
    [`${APP}#${CONFLICTS}`, { conflicts: true }],
    [`${APP}#${FALLS_BEHIND}`, { fallsBehind: true }],
    // Red on the first PR however often it is fixed; the restart passes.
    [`${LIB}#${NEVER_GREEN}`, { ci: ["red", "red", "red", "red", "green"] }],
  ]);
  const hub = new HolidayGitHub(START, scripts);
  scripts.set(`${APP}#${ADMIN_ONLY}`, { repair: adminRepair(hub, sentWrites) });
  const add = (
    repo: string,
    number: number,
    body = "",
    labels = ["work-on"],
  ) =>
    hub.addIssue({
      repo,
      number,
      title: `Task ${number}`,
      body,
      labels,
      author: OWNER_LOGIN,
    });
  // The two that need somebody else are first in the queue on purpose.
  add(APP, ADMIN_ONLY, ADMIN_BODY, ["top-priority"]);
  add(APP, OUTSIDE_WAIT, "Depends on #90", ["top-priority"]);
  add(APP, 90, "The supplier ships version 3.", []);
  add(APP, PLAIN);
  add(APP, CRASHES);
  add(APP, RED_ONCE);
  add(APP, REVIEWED_TWICE);
  add(APP, CONFLICTS);
  add(APP, FALLS_BEHIND);
  add(APP, DEPENDS, `Depends on #${RED_ONCE}`);
  add(APP, UNAPPROVED, "", []);
  add(LIB, NEVER_GREEN);
  return { hub, sentWrites };
}

async function census(hub: HolidayGitHub) {
  const observedAt = hub.now();
  const gh = hubJson(hub);
  const cohort = { start: START, end: observedAt, observedAt };
  return buildPrCompletionReport({
    cohort,
    ...hubPrEvidence(hub),
    actions: [],
    ciRuns: [],
    regressions: [],
    deployments: [],
    expectedDeployment: {
      components: ["worker"],
      revision: "a".repeat(40),
      policyFingerprint: "b".repeat(64),
      maxHeartbeatAgeHours: 24,
    },
    issueCompletions: await collectIssueCompletions([APP, LIB], cohort, gh),
    outstandingIssues: await collectOutstandingIssues([APP, LIB], gh, {
      approvalLabels: ["top-priority", "work-on", "low-priority"],
      needsHumanLabel: "needs-human",
      failedOnceLabel: "failed-once",
      fleetLogins: [FLEET_LOGIN],
      observedAt,
    }),
  }).census;
}

Deno.test("Issue #5989: two unattended weeks end with every finishable issue merged, reviewed and green, and the rest explained", async () => {
  const { hub, sentWrites } = world();
  const fleet = await holidayFleet(hub, [APP, LIB]);
  const seenWhileAway = new Set<string>();
  try {
    const end = hub.nowMs + HOLIDAY_MS;
    for (let run = 0; hub.nowMs < end; run++) {
      assert(run < 1000, "the simulated clock is not advancing");
      await fleet.runWorker(run % 2 === 0 ? "host-a" : "host-b");
      for (const item of (await census(hub)).items) {
        if (item.kind === "pr") {
          for (const reason of item.reasons) {
            seenWhileAway.add(`${item.class}: ${reason}`);
          }
        }
      }
    }

    // The fake met no command it does not model, and no lane reported an error.
    assertEquals(hub.unknownCommands, []);
    assertEquals(fleet.errors, []);

    // Completed means GitHub merged it: armed, green and approved, once each.
    const finishable = [
      ...[PLAIN, CRASHES, RED_ONCE, REVIEWED_TWICE],
      ...[CONFLICTS, FALLS_BEHIND, DEPENDS, NEVER_GREEN],
    ];
    assertEquals(
      hub.merges.map((m) => m.issue).sort((a, b) => a - b),
      finishable,
    );
    for (const { key, ...merge } of hub.merges) {
      assertEquals(
        merge,
        { issue: merge.issue, ci: "green", review: "approved", armed: true },
        key,
      );
    }
    for (const n of finishable) {
      const repo = n === NEVER_GREEN ? LIB : APP;
      assertEquals(hub.issue(repo, n).state, "CLOSED", `${repo}#${n}`);
    }

    // Every retry is bounded: exact agent runs per lane over the two weeks.
    assertEquals(Object.fromEntries(fleet.agentRuns), {
      [`issue ${APP}#${PLAIN}`]: 1,
      [`issue ${APP}#${CRASHES}`]: 2,
      [`issue ${APP}#${RED_ONCE}`]: 1,
      [`ci ${APP}#${RED_ONCE}`]: 1,
      [`issue ${APP}#${REVIEWED_TWICE}`]: 1,
      // The first round found nothing to change; the reviewer asked again.
      [`feedback ${APP}#${REVIEWED_TWICE}`]: 2,
      [`issue ${APP}#${CONFLICTS}`]: 2,
      // Three failed resolutions, then the pass that restarts the issue.
      [`conflict ${APP}#${CONFLICTS}`]: 4,
      [`issue ${APP}#${FALLS_BEHIND}`]: 1,
      [`issue ${APP}#${DEPENDS}`]: 1,
      [`issue ${LIB}#${NEVER_GREEN}`]: 2,
      // Three fixes, then the pass that finds the cap spent and restarts.
      [`ci ${LIB}#${NEVER_GREEN}`]: 4,
    });

    // The crashed run's saved commit is on the branch another host finished.
    const crashed = fleet.hosts.filter((_, i) =>
      fleet.claims[i] === `${APP}#${CRASHES}`
    );
    assertEquals(new Set(crashed).size, 2);
    assertEquals(hub.branches.get(`${APP}:issue-${CRASHES}-work`)?.length, 3);

    // A restarted issue leaves its first PR closed and its first branch whole.
    for (
      const [repo, issue] of [[APP, CONFLICTS], [LIB, NEVER_GREEN]] as const
    ) {
      const prs = [...hub.prs.values()].filter((pr) =>
        pr.repo === repo && pr.body === `Closes #${issue}`
      );
      assertEquals(prs.map((pr) => pr.state), ["CLOSED", "MERGED"]);
      assert((hub.branches.get(`${repo}:${prs[0]!.head}`)?.length ?? 0) > 0);
      const told = hub.issue(repo, issue).comments.map((c) => c.body).join(
        "\n",
      );
      assertStringIncludes(told, `#${prs[0]!.number}`);
    }

    // The dependant waited for its prerequisite, and only for that.
    assert(
      fleet.claims.indexOf(`${APP}#${DEPENDS}`) >
        fleet.claims.indexOf(`${APP}#${RED_ONCE}`),
    );

    // Not approved, or waiting on an outside release: never claimed.
    assertEquals(fleet.claims.includes(`${APP}#${UNAPPROVED}`), false);
    assertEquals(fleet.claims.includes(`${APP}#${OUTSIDE_WAIT}`), false);

    // The owner-only setting: never written, recorded with its cause once per
    // recheck window, and re-planned about daily rather than every few minutes.
    assertEquals(sentWrites, []);
    const recorded = hub.issue(APP, ADMIN_ONLY).comments;
    assertEquals(
      recorded.map((c) => parseAdminRepairBlocker(c.body)?.kind),
      ["token-lacks-admin", "token-lacks-admin"],
    );
    assertStringIncludes(recorded[0]!.body, "BP-REPO-SECRET-SCANNING-OFF");
    const adminClaims = fleet.claims.filter((c) =>
      c === `${APP}#${ADMIN_ONLY}`
    );
    assert(adminClaims.length <= 24, `${adminClaims.length} claims`);

    // Nothing was handed to a person by label.
    for (const issue of hub.issues.values()) {
      assertEquals(issue.labels.includes("needs-human"), false);
    }

    // While away, the census named live fleet-owned faults as such.
    assertEquals([...seenWhileAway].sort(), [
      "fleet-recoverable: changes-requested",
      "fleet-recoverable: ci-failure",
    ]);
    // On return: what is finished first, then the two genuine waits.
    const final = await census(hub);
    assertEquals(final.completedIssues, finishable.length);
    assertEquals(final.items, [
      {
        kind: "issue",
        repo: APP,
        number: OUTSIDE_WAIT,
        class: "dependency-external",
        reasons: [`depends-on:${APP}#90`],
      },
      {
        kind: "issue",
        repo: APP,
        number: ADMIN_ONLY,
        class: "human-authority",
        reasons: ["admin-repair:token-lacks-admin"],
      },
    ]);
  } finally {
    await fleet.close();
  }
});

Deno.test("Issue #5989: a run that outlives its credential loses access, keeps its work, and its restart gets the same scope and no more", async () => {
  await withTempDir(async (dir) => {
    const clock = new FakeClock(Date.parse(START));
    const github = new FakeTokenService(() => clock.now());
    const privateKeyPath = await keyFile(dir);
    const app = {
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath,
      fetchFn: github.fetch,
    };
    const warnings: string[] = [];
    const start = async (name: string, repository: string) => {
      const runDir = `${dir}/${name}`;
      await Deno.mkdir(runDir);
      return await startRunCredential({ dir: runDir, repository }, {
        mintWrite: productionRunTokenMinter({ ...app, repository }),
        mintRead: productionRunReadTokenMinter(app),
        revoke: (token) => revokeInstallationToken(token, github.fetch),
        clock,
        warn: (message) => warnings.push(message),
      });
    };

    const work = `${dir}/work.txt`;
    await Deno.writeTextFile(work, "saved by the first run");
    const first = await start("first", APP);
    const firstTokens = [first.currentToken(), first.currentReadToken()];

    // GitHub stops minting for longer than the token lives.
    github.failingPosts = {
      status: 500,
      remaining: Number.POSITIVE_INFINITY,
    };
    clock.advance(45 * MINUTE);
    for (const delay of [30_000, 60_000, 120_000]) {
      await settle(
        () => clock.pendingDelays().includes(delay),
        `retry wait of ${delay}ms`,
      );
      clock.advance(delay);
    }
    await settle(() => warnings.length > 0, "refresh failure warned");
    clock.advance(HOUR);
    await settle(
      async () => (await readOrUndefined(first.tokenFile)) === undefined,
      "the expired token file is removed",
    );
    // Nothing broader stands in for the expired token.
    assertEquals(first.currentToken(), undefined);
    assertEquals(first.currentReadToken(), undefined);
    await first.stop();

    github.failingPosts = undefined;
    const second = await start("second", APP);
    const other = await start("other", LIB);
    try {
      assertEquals(await Deno.readTextFile(work), "saved by the first run");
      assertEquals(firstTokens.includes(second.currentToken()), false);
      // The write mints of the first run and of its restart ask for the same
      // one repository at the same level; the other run asks for its own.
      const writeMints = github.requests.filter((r) =>
        r.method === "POST" &&
        (r.body as { repositories?: string[] }).repositories !== undefined
      ).map((r) => r.body);
      const restart = writeMints.at(-2) as { repositories: string[] };
      assertEquals(restart, writeMints[0]);
      assertEquals(restart.repositories, ["app"]);
      assertEquals(
        (writeMints.at(-1) as { repositories: string[] }).repositories,
        ["lib"],
      );
      // Ending the restarted run leaves the concurrent one signed in.
      const otherToken = other.currentToken();
      await second.stop();
      assertEquals(github.revoked.includes(otherToken!), false);
      assertEquals(
        await Deno.readTextFile(other.tokenFile),
        `${otherToken}\n`,
      );
    } finally {
      await second.stop();
      await other.stop();
    }
    for (const message of warnings) {
      assertEquals(message.includes("ghs_test_"), false);
      assertStringIncludes(message, APP);
    }
  });
});
