/**
 * Unattended holiday soak regression (Issue #5972).
 *
 * Drives, with injected clocks and fakes, the production decisions that let an
 * approved batch finish with nobody babysitting it: the self-heal recovery
 * decision (#5726), the dependency gate, the worker's own admin-only
 * repo-settings repair (`repairAdminOnlyFinding`: a write-role token is a
 * recorded blocker with no write and no repeat; an admin token applies it), the
 * production candidate scan (`collectLabelCandidates`) holding only a
 * dependency-blocked issue while the ones behind it stay claimable, the
 * per-run GitHub credential refusal and retry (#5879, reusing its fixtures;
 * the retried run's child environment is built with the production
 * `buildClaudeChildEnv`, as in #5849, and holds no unselected provider token,
 * App signing key or earlier run's token), missing container runtime
 * detection, label-adder trust, the stalled-restart re-queue label decision
 * (`planRequeueLabel`, Issue #2277) and the provisioner's redaction of a
 * refusal reason (`provisionAgentGhCredential`, which scrubs a synthetic
 * credential from the reason and keeps its cause), and the production launch
 * plan's per-launch Claude pool staging across a relaunch and a concurrent
 * launch's cleanup (Issue #5973). No network, no real
 * credentials, no wall-clock sleeps.
 *
 * Whole issues through the real loop are in
 * `unattended_holiday_orchestration_5989_test.ts`, and split-out and partial
 * work (#5892, #5971) in `unattended_holiday_successors_5990_test.ts`.
 */

import { fakeClock } from "./support/fake_clock.ts";
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import {
  decideSelfHealRecovery,
  type SelfHealDecision,
  type SelfHealInput,
} from "../lib/self_heal_recovery.ts";
import type { ReleaseAttempt } from "../lib/heartbeat_storage.ts";
import { isDependencyBlocked } from "../lib/issue_finder_common.ts";
import type { IssueFetcher } from "../lib/issue_dependencies.ts";
import {
  adminRepairBlockerIsCurrent,
  type AdminRepairDeps,
  FINDING_STEP_KIND,
  isAdminOnlyRepoSettingsIssue,
  type RecordedAdminRepairBlocker,
  repairAdminOnlyFinding,
  RepoAdminBlockedError,
  WORKER_FIXABLE_REPO_FINDINGS,
} from "../lib/admin_only_finding.ts";
import type { HardenRepoOutcome } from "../lib/repo_settings_harden.ts";
import { collectLabelCandidates } from "../lib/collect_label_candidates.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import {
  type MintedRunToken,
  provisionAgentGhCredential,
} from "../lib/agent_run_credential.ts";
import { buildClaudeChildEnv } from "../lib/claude_env.ts";
import { runClaudeWithTimeout } from "../lib/claude_runner.ts";
import { providerInvocationFixture } from "./support/provider_invocation_fixture.ts";
import { withAgentStub } from "./support/agent_stub.ts";
import {
  candidatesForPlatform,
  type ContainerRuntimeProbe,
} from "../lib/container_runtime.ts";
import { detectContainerRuntimeForCommand } from "../commands/container_runtime_detect.ts";
import { wasLabelAddedByAllowedAuthor } from "../lib/issue_query.ts";
import {
  type AbandonRestartRequest,
  buildStalledRestartIssueComment,
  planRequeueLabel,
} from "../lib/conflict_abandon_restart.ts";
import { REDACTION_PLACEHOLDER } from "../lib/secret_redaction.ts";
import { buildLaunchPlanForCommand } from "../commands/container_launch_plan.ts";
import type { ContainerLaunchPlan } from "../lib/container_launch.ts";
import {
  providerCredentialStageRoot,
  removeStagedProviderCredentials,
} from "../lib/provider_credential_stage.ts";
import { REPO_ROOT as LAUNCHER_REPO_ROOT } from "./fixtures/launcher_harness.ts";
import {
  CAPPED_PERMISSIONS,
  FakeClock,
  READ_PERMISSIONS,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

const REPO = "acme/widgets";
const HOUR_MS = 3_600_000;
const TICK_HOURS = 12;
const HOLIDAY_HOURS = 14 * 24;
const PREREQ_CLOSES_AT_HOUR = 3 * 24;
const FP_A = "0123456789ab";
const FP_B = "ba9876543210";
const SYNTHETIC_PREFIX = "synthetic-5972-";

Deno.test("Issue #5972: provider isolation refusal across retries and fallback retains work and a concurrent invocation", async () => {
  const fixture = await providerInvocationFixture();
  try {
    const concurrent = await fixture.prepare("claude");
    await Deno.writeTextFile(
      `${concurrent.config}/keep.txt`,
      "concurrent-state",
    );
    await Deno.writeTextFile(
      `${fixture.parent.WORK_DIR}/keep.txt`,
      "retained-work",
    );
    await withAgentStub("printf unrestricted-fallback", async (stub) => {
      for (const provider of ["claude", "claude", "codex"]) {
        const result = await runClaudeWithTimeout({
          clock: fakeClock(),
          prompt: "harmless check",
          agentProvider: provider,
          agentBinaryPath: stub.path,
          parentEnv: fixture.parent,
          env: fixture.env,
          workDir: fixture.parent.WORK_DIR,
          unshareBinary: `${fixture.dir}/missing-unshare`,
          timeoutSeconds: 60,
        });
        assertEquals(result.ok, false);
        if (result.ok) throw new Error("unrestricted fallback was launched");
        assertStringIncludes(
          result.error.message,
          "[PROVIDER_ISOLATION_UNAVAILABLE]",
        );
        assertEquals(
          result.error.message.includes("synthetic-selected-"),
          false,
        );
        assertEquals(
          await Deno.readTextFile(`${concurrent.config}/keep.txt`),
          "concurrent-state",
        );
        assertEquals(
          await Deno.readTextFile(`${fixture.parent.WORK_DIR}/keep.txt`),
          "retained-work",
        );
        assertEquals(
          (await Array.fromAsync(
            Deno.readDir(concurrent.invocation.rootMask.root),
          )).map((entry) => entry.name),
          [concurrent.invocation.rootMask.keep.split("/").pop()],
        );
      }
    });
    await concurrent.invocation.finish();
  } finally {
    await fixture.cleanup();
  }
});

const noProgressTimeout = (fp: string): ReleaseAttempt => ({
  epoch: 0,
  host: "h",
  text: `no PR (\`timeout\`, phase \`execute\`) work=${fp}`,
});
const stall = (category: string, fp?: string): ReleaseAttempt => ({
  epoch: 0,
  host: "h",
  text: `no PR (\`${category}\`, phase \`execute\`)${fp ? ` work=${fp}` : ""}`,
});

const FIXABLE_FINDING_ID = [...WORKER_FIXABLE_REPO_FINDINGS][0]!;
const FIXABLE_BODY = `<!-- finding-id: ${FIXABLE_FINDING_ID} -->\n\n` +
  "## Suggested fix\n\nAdd a SECURITY.md describing how to report issues.";

const ADMIN_BODY =
  "<!-- finding-id: BP-REPO-SECRET-SCANNING-OFF -->\n\n## Suggested fix\n\n" +
  "Repository admin action — the worker cannot change repository settings.";

const WRITE_ROLE = { admin: false, maintain: false, push: true, pull: true };
const ADMIN_ROLE = { admin: true, maintain: true, push: true, pull: true };
/** The fake repository's setting, which only a sent write turns on. */
interface FakeSetting {
  secretScanningOn: boolean;
}

/**
 * Repair seams in the shape `worker/deno/tests/admin_only_finding_test.ts`
 * uses: the read-only plan has the finding's one step to write while the
 * setting is off, a write turns it on, and the role read returns `role`.
 */
function adminDeps(
  role: Record<string, boolean>,
  knownBlockers: readonly RecordedAdminRepairBlocker[],
  setting: FakeSetting,
): AdminRepairDeps {
  const outcome = (planned: boolean): HardenRepoOutcome => ({
    results: planned
      ? [{
        step: {
          kind: FINDING_STEP_KIND["BP-REPO-SECRET-SCANNING-OFF"]!,
          title: "Enable secret scanning",
          method: "PATCH",
          endpoint: `repos/${REPO}`,
        },
        status: "planned",
      }]
      : [],
    verifiedFindings: Object.keys(FINDING_STEP_KIND),
    coordinates: [],
    referenceCount: 0,
    templateReferenceCount: 0,
    unreadable: [],
  });
  return {
    harden: (_repo, _kinds, apply) => {
      if (apply) {
        setting.secretScanningOn = true;
        return Promise.resolve(outcome(false));
      }
      return Promise.resolve(outcome(!setting.secretScanningOn));
    },
    readGitHub: (endpoint) =>
      Promise.resolve(
        endpoint === `repos/${REPO}`
          ? { ok: true, value: { permissions: role } }
          : { ok: false, error: new Error(`unexpected read ${endpoint}`) },
      ),
    knownBlockers,
  };
}

/** Fake fetcher whose prerequisite state flips with the simulated clock. */
function fetcherFor(
  bodies: Map<number, string>,
  open: Set<number>,
): IssueFetcher {
  return {
    getIssueState: (_repo, number) =>
      Promise.resolve({
        number,
        state: open.has(number) ? "OPEN" : "CLOSED",
        title: `Issue #${number}`,
      }),
    getSubIssues: () => Promise.resolve([]),
    getIssueBody: (_repo, number) => Promise.resolve(bodies.get(number) ?? ""),
  };
}

type Outcome = "pending" | "completed" | "parked" | "split" | "deferred";
interface Item {
  number: number;
  outcome: Outcome;
  completedAtHour?: number;
  attempts: ReleaseAttempt[];
}

Deno.test("Issue #5972: a 14-day unattended batch: blocked and human-only items park only themselves while independent work completes", async () => {
  const PREREQ = 100;
  const bodies = new Map<number, string>([
    [PREREQ, "The prerequisite."],
    [1, "Add the first report."],
    [2, "Add the second report."],
    [3, `Add the report.\n\nDepends on #${PREREQ}`],
    [8, ADMIN_BODY],
    [9, FIXABLE_BODY],
  ]);
  const open = new Set([PREREQ]);
  const fetcher = fetcherFor(bodies, open);
  const clock = new FakeClock(Date.UTC(2026, 11, 20));
  const start = clock.now();

  const mk = (number: number, attempts: ReleaseAttempt[] = []): Item => ({
    number,
    outcome: "pending",
    attempts,
  });
  // 1, 2 independent; 3 depends; 4/5 repeat no-progress timeouts (with and
  // without a planning hand-off); 6 restarted; 7 externally stalled (a rate
  // limit, which production defers: it stays deferred and is not completed by
  // this test); 8 human-only; 9 worker-fixable finding.
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => mk(n));
  items[5]!.attempts = [
    noProgressTimeout(FP_A),
    noProgressTimeout(FP_B),
    stall("scheduled-release", FP_B),
  ];
  const decisions: Array<{ number: number; decision: SelfHealDecision }> = [];
  const blockedLog: Array<{ hour: number; blocked: boolean }> = [];
  const splitAfter = new Map<number, number>();
  // The blocker comments the worker posted on item 8, with the time posted.
  const adminBlockers: Array<
    RecordedAdminRepairBlocker & { createdAt: string }
  > = [];
  const adminOutcomes: Array<
    { hour: number; kind: string; unchanged: boolean }
  > = [];
  const adminSetting: FakeSetting = { secretScanningOn: false };

  const decide = (item: Item, handoff: boolean): SelfHealDecision => {
    const input: SelfHealInput = {
      attempts: item.attempts,
      analysisOnly: false,
      longJobLabels: [],
      planningHandoffAvailable: handoff,
      oversizedByClarity: false,
      branchCriteria: null,
    };
    const decision = decideSelfHealRecovery(input);
    decisions.push({ number: item.number, decision });
    return decision;
  };

  for (let hour = 0; hour <= HOLIDAY_HOURS; hour += TICK_HOURS) {
    clock.advance(start + hour * HOUR_MS - clock.now());
    if (hour >= PREREQ_CLOSES_AT_HOUR) open.delete(PREREQ);
    for (const item of items) {
      if (
        item.outcome === "completed" || item.outcome === "split" ||
        item.outcome === "deferred"
      ) {
        continue;
      }
      const done = () => {
        item.outcome = "completed";
        item.completedAtHour = hour;
      };
      switch (item.number) {
        case 1:
        case 2:
        case 3: {
          const blocked = await isDependencyBlocked(REPO, item.number, fetcher);
          if (item.number === 3) blockedLog.push({ hour, blocked });
          if (!blocked) {
            done();
          }
          break;
        }
        case 4:
        case 5: {
          item.attempts.push(noProgressTimeout(FP_A));
          const d = decide(item, item.number === 4);
          if (d.action === "decompose" || d.action === "narrow-scope") {
            // A split is not a completed issue: its work continues as new issues.
            splitAfter.set(item.number, item.attempts.length);
            item.outcome = "split";
          }
          break;
        }
        case 6: {
          const d = decide(item, true);
          if (d.action === "resume") done();
          break;
        }
        case 7: {
          // Its one claim stalls on a rate limit: production defers it, so it
          // is neither split nor handed to a person.
          item.attempts.push(stall("rate-limit"));
          const d = decide(item, true);
          // Not completed: a deferred item is left for its external stall to clear.
          if (d.action === "defer-external") item.outcome = "deferred";
          break;
        }
        case 8:
        case 9: {
          // Production decides: a body classified admin-only goes to the
          // worker's own repair, whose token role and recorded blocker decide
          // whether a write is sent; anything else is ordinary coding work.
          const body = bodies.get(item.number)!;
          if (!isAdminOnlyRepoSettingsIssue(body)) {
            done();
            break;
          }
          const result = await repairAdminOnlyFinding(
            REPO,
            body,
            // The production window function decides: a record past the
            // recheck window is not passed, so it is rechecked at most weekly.
            adminDeps(
              WRITE_ROLE,
              adminBlockers.filter((b) =>
                adminRepairBlockerIsCurrent(b.createdAt, clock.now())
              ),
              adminSetting,
            ),
          );
          if (result.ok) {
            done();
          } else {
            assert(result.error instanceof RepoAdminBlockedError);
            adminOutcomes.push({
              hour,
              kind: result.error.blocker.kind,
              unchanged: result.error.unchanged,
            });
            if (!result.error.unchanged) {
              adminBlockers.push({
                fingerprint: result.error.blocker.fingerprint,
                kind: result.error.blocker.kind,
                createdAt: new Date(start + hour * HOUR_MS).toISOString(),
              });
            }
            item.outcome = "parked";
          }
          break;
        }
      }
    }
  }

  const byNumber = (n: number) => items.find((i) => i.number === n)!;
  // Independent work is claimed on day 0 and never waits behind the dependant.
  assert(isAdminOnlyRepoSettingsIssue(ADMIN_BODY));
  for (const n of [1, 2]) assertEquals(byNumber(n).completedAtHour, 0);
  // The dependant is blocked until the prerequisite closes, then claimable.
  const before = blockedLog.filter((e) => e.hour < PREREQ_CLOSES_AT_HOUR);
  assert(before.length > 0 && before.every((e) => e.blocked));
  assertEquals(byNumber(3).completedAtHour, PREREQ_CLOSES_AT_HOUR);
  // No indefinite identical retry: the second identical timeout splits.
  assertEquals(splitAfter.get(4), 2);
  assertEquals(splitAfter.get(5), 2);
  assertEquals(
    decisions.filter((d) => d.number === 4).at(-1)!.decision.action,
    "decompose",
  );
  assertEquals(
    decisions.filter((d) => d.number === 5).at(-1)!.decision.action,
    "narrow-scope",
  );
  // Item 7 is deferred by production (rate limit): never split, never handed to a person.
  assertEquals(
    decisions.filter((d) => d.number === 7).at(-1)!.decision.action,
    "defer-external",
  );
  // The external stall defers only item 7: it is neither split nor handed to a person, and its completion is not claimed by this test.
  assertEquals(byNumber(7).outcome, "deferred");
  assertEquals(byNumber(7).completedAtHour, undefined);
  // A split or narrowed issue is not completed.
  for (const n of [4, 5]) {
    assertEquals(byNumber(n).outcome, "split", `issue ${n}`);
    assertEquals(byNumber(n).completedAtHour, undefined, `issue ${n}`);
  }
  // Restart keeps the preserved work fingerprint and resumes.
  const restart = decisions.find((d) => d.number === 6)!.decision;
  assertEquals(restart.action, "resume");
  assertEquals(restart.latestFingerprint, FP_B);
  // Human-only: the production repair refuses a write-role token before any
  // write. The setting is never written; a recheck within the window is the
  // recorded blocker, unchanged, and a record past the window is diagnosed
  // afresh (still with no write). The worker-fixable control completes.
  assertEquals(adminSetting.secretScanningOn, false);
  assert(adminOutcomes.length > 2);
  assert(adminOutcomes.every((o) => o.kind === "token-lacks-admin"));
  // Hour 168 is exactly 7 days, still current (the rule is strictly greater than); 180 is the first 12-hour tick past it.
  assertEquals(
    adminOutcomes.filter((o) => !o.unchanged).map((o) => o.hour),
    [0, 180],
  );
  assertEquals(byNumber(8).outcome, "parked");
  assertEquals(byNumber(8).completedAtHour, undefined);
  for (const n of [1, 2, 3, 6, 9]) {
    assertEquals(byNumber(n).outcome, "completed", `issue ${n}`);
  }
});

Deno.test("Issue #5972: a retry after a failed or over-wide mint gets a fresh single-repository token and leaks nothing", async () => {
  await withTempDir(async (dir) => {
    const warnings: string[] = [];
    const revoked: string[] = [];
    const clock = new FakeClock(Date.UTC(2026, 11, 20));
    let writes = 0;
    const minted: string[] = [];
    const expiresAt = () => new Date(clock.now() + HOUR_MS);
    const write = (extra?: Partial<MintedRunToken>) => () => {
      const token = `${SYNTHETIC_PREFIX}write-${++writes}`;
      minted.push(token);
      return Promise.resolve<MintedRunToken>({
        token,
        expiresAt: expiresAt(),
        permissions: CAPPED_PERMISSIONS,
        repositories: [REPO],
        repositoryIds: [4242],
        ...extra,
      });
    };
    const read = (
      permissions: Record<string, string> = READ_PERMISSIONS,
      extra?: Partial<MintedRunToken>,
    ) =>
    () => {
      const token = `${SYNTHETIC_PREFIX}read-${writes}`;
      minted.push(token);
      return Promise.resolve<MintedRunToken>({
        token,
        expiresAt: expiresAt(),
        permissions,
        ...extra,
      });
    };
    let runs = 0;
    // While refusing, every revoke fails with the token in its message, so the
    // production warning and its scrubbing are exercised.
    let refusing = true;
    const provision = (
      deps: {
        mintWrite: () => Promise<MintedRunToken>;
        mintRead: () => Promise<MintedRunToken>;
      },
      baseEnv: Record<string, string> = {},
    ) =>
      provisionAgentGhCredential({
        managed: false,
        baseEnv,
        repository: REPO,
        phase: undefined,
        appConfig: {
          appId: "42",
          installationId: "7",
          privateKeyPath: "/nonexistent/app-key.pem",
        },
        warn: (m) => warnings.push(m),
        makeDir: async () => {
          const d = `${dir}/run-${++runs}`;
          await Deno.mkdir(d);
          return d;
        },
        deps: {
          ...deps,
          clock,
          revoke: (t) => {
            revoked.push(t);
            return refusing
              ? Promise.reject(new Error(`HTTP 500 revoking ${t}`))
              : Promise.resolve();
          },
          probe: () => Promise.resolve({ kind: "valid" }),
          checkDefaultBranch: () =>
            Promise.resolve({ kind: "protected" as const }),
        },
      });

    // Expired or revoked installation: the mint throws, the run is refused.
    const refused = await provision({
      mintWrite: () =>
        Promise.reject(new Error("HTTP 401 Bad credentials (installation)")),
      mintRead: read(),
    });
    assert(refused.kind === "failed");
    assertStringIncludes(refused.reason, "AGENT_GH_TOKEN_MINT_FAILED");
    assertStringIncludes(refused.reason, REPO);
    assertStringIncludes(refused.reason, "HTTP 401 Bad credentials");

    // Over-wide tokens are refused, never launched, and never echoed.
    const wideCases: Array<[string, Partial<MintedRunToken>, string]> = [
      [
        "extra repository",
        { repositories: [REPO, "acme/other"] },
        "not exactly",
      ],
      ["permission above ceiling", {
        permissions: { ...CAPPED_PERMISSIONS, administration: "write" },
      }, "which the run's permission ceiling does not include"],
    ];
    for (const [label, wide, cause] of wideCases) {
      const outcome = await provision({
        mintWrite: write(wide),
        mintRead: read(),
      });
      assert(outcome.kind === "failed", label);
      assertStringIncludes(outcome.reason, "AGENT_GH_TOKEN_MINT_FAILED", label);
      assertStringIncludes(outcome.reason, cause, label);
      assert(!outcome.reason.includes(SYNTHETIC_PREFIX), label);
    }
    // A read token that carries write permission is refused too.
    const wideRead = await provision({
      mintWrite: write(),
      mintRead: read({ ...READ_PERMISSIONS, contents: "write" }),
    });
    assert(wideRead.kind === "failed");
    assertStringIncludes(wideRead.reason, "AGENT_GH_TOKEN_MINT_FAILED");
    assertStringIncludes(wideRead.reason, "above its ceiling");
    assert(!wideRead.reason.includes(SYNTHETIC_PREFIX));
    // The read token must stay installation-wide: one narrowed to a repository
    // list is refused, so a retry cannot quietly lose the approved read scope.
    const narrowedRead = await provision({
      mintWrite: write(),
      mintRead: read(READ_PERMISSIONS, { repositories: [REPO] }),
    });
    assert(narrowedRead.kind === "failed");
    assertStringIncludes(narrowedRead.reason, "AGENT_GH_TOKEN_MINT_FAILED");
    assertStringIncludes(
      narrowedRead.reason,
      "instead of covering the whole installation",
    );
    assert(!narrowedRead.reason.includes(SYNTHETIC_PREFIX));
    const earlierToken = `${SYNTHETIC_PREFIX}write-${writes}`;
    const earlierTokens = [...minted];
    // Every token minted by a refused run was revoked, never left live.
    assert(earlierTokens.length > 0);
    for (const t of earlierTokens) assert(revoked.includes(t), "revoked");

    // The retry mints fresh tokens for the same one repository. Its base
    // environment carries the refused run's token, as a restarted worker's would.
    refusing = false;
    const retry = await provision(
      { mintWrite: write(), mintRead: read() },
      { GH_TOKEN: earlierToken, GITHUB_TOKEN: earlierToken },
    );
    assert(retry.kind === "provisioned");
    try {
      const fresh = retry.env["GH_TOKEN"]!;
      assertStringIncludes(fresh, SYNTHETIC_PREFIX);
      assertNotEquals(fresh, earlierToken);
      // GITHUB_TOKEN was in the base environment, so production overwrites it with the fresh token.
      assertEquals(retry.env["GITHUB_TOKEN"], fresh);
      assertEquals((await Deno.readTextFile(retry.tokenFile)).trim(), fresh);
      const readToken = (await Deno.readTextFile(retry.readTokenFile)).trim();
      assertNotEquals(readToken, fresh);
      // The provisioned run carries no earlier run's token anywhere.
      const files = [
        await Deno.readTextFile(retry.tokenFile),
        await Deno.readTextFile(retry.readTokenFile),
      ];
      for (const earlier of earlierTokens) {
        for (const v of [...Object.values(retry.env), ...files]) {
          assert(!v.includes(earlier), "earlier token leaked into the retry");
        }
      }
    } finally {
      await retry.stop();
    }
    // Positive control: the refused runs' revoke failures were warned about.
    assert(warnings.some((w) => w.includes("AGENT_GH_TOKEN_REVOKE_FAILED")));
    assert(warnings.every((w) => !w.includes(SYNTHETIC_PREFIX)));
  }, "holiday-5972-");
});

Deno.test("Issue #5972: a retried run's agent child environment holds only the selected provider token and the retry's fresh GH_TOKEN", async () => {
  await withTempDir(async (dir) => {
    const clock = new FakeClock(Date.UTC(2026, 11, 20));
    const expiresAt = () => new Date(clock.now() + HOUR_MS);
    // The earlier worker run's token, still carried by the restarted worker.
    const PREVIOUS_RUN_TOKEN = `${SYNTHETIC_PREFIX}previous-run-gh`;
    const SELECTED = `${SYNTHETIC_PREFIX}selected-provider`;
    const UNSELECTED = `${SYNTHETIC_PREFIX}unselected-provider`;
    const APP_KEY = `${SYNTHETIC_PREFIX}app-signing-key`;
    const FRESH_WRITE = `${SYNTHETIC_PREFIX}retry-write`;
    const FRESH_READ = `${SYNTHETIC_PREFIX}retry-read`;
    const baseEnv: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      HOME: dir,
      GH_TOKEN: PREVIOUS_RUN_TOKEN,
      GITHUB_TOKEN: PREVIOUS_RUN_TOKEN,
      CLAUDE_CODE_OAUTH_TOKEN: SELECTED,
      CLAUDE_CODE_OAUTH_TOKEN_2: UNSELECTED,
      GITHUB_APP_PRIVATE_KEY: APP_KEY,
      GITHUB_APP_PRIVATE_KEY_PATH: `${dir}/app-key.synthetic`,
    };
    const writeMint = (token: string) => () =>
      Promise.resolve<MintedRunToken>({
        token,
        expiresAt: expiresAt(),
        permissions: CAPPED_PERMISSIONS,
        repositories: [REPO],
        repositoryIds: [4242],
      });
    const readMint = () =>
      Promise.resolve<MintedRunToken>({
        token: FRESH_READ,
        expiresAt: expiresAt(),
        permissions: READ_PERMISSIONS,
      });
    let runs = 0;
    const provision = (mintWrite: () => Promise<MintedRunToken>) =>
      provisionAgentGhCredential({
        managed: false,
        baseEnv,
        repository: REPO,
        phase: undefined,
        appConfig: {
          appId: "42",
          installationId: "7",
          privateKeyPath: "/nonexistent/app-key.pem",
        },
        warn: () => {},
        makeDir: async () => {
          const d = `${dir}/run-${++runs}`;
          await Deno.mkdir(d);
          return d;
        },
        deps: {
          mintWrite,
          mintRead: readMint,
          clock,
          revoke: () => Promise.resolve(),
          probe: () => Promise.resolve({ kind: "valid" }),
          checkDefaultBranch: () =>
            Promise.resolve({ kind: "protected" as const }),
        },
      });

    // The first worker run's write mint is refused: that run fails closed.
    const refused = await provision(() =>
      Promise.reject(new Error("HTTP 401 Bad credentials (installation)"))
    );
    assert(refused.kind === "failed");

    // The retry mints fresh tokens for the same repository.
    const retry = await provision(writeMint(FRESH_WRITE));
    assert(retry.kind === "provisioned");
    try {
      const child = buildClaudeChildEnv(retry.env);
      // The agent's gh authenticates with the retry's fresh token only.
      assertEquals(child["GH_TOKEN"], FRESH_WRITE);
      assertEquals(
        (await Deno.readTextFile(retry.tokenFile)).trim(),
        child["GH_TOKEN"],
      );
      assertNotEquals(child["GH_TOKEN"], PREVIOUS_RUN_TOKEN);
      // GITHUB_TOKEN is on the child allow-list, so the fresh token survives.
      assertEquals(child["GITHUB_TOKEN"], FRESH_WRITE);
      // The permitted operation keeps its selected provider credential.
      assertEquals(child["CLAUDE_CODE_OAUTH_TOKEN"], SELECTED);
      for (
        const name of [
          "CLAUDE_CODE_OAUTH_TOKEN_2",
          "GITHUB_APP_PRIVATE_KEY",
          "GITHUB_APP_PRIVATE_KEY_PATH",
        ]
      ) {
        assert(!(name in child), `${name} must not reach the agent child`);
      }
      const values = Object.values(child);
      for (const secret of [UNSELECTED, APP_KEY, PREVIOUS_RUN_TOKEN]) {
        assert(
          !values.some((value) => value.includes(secret)),
          "the agent child environment carries a credential this run did not select or an earlier run's token",
        );
      }
    } finally {
      await retry.stop();
    }
  }, "holiday-5972-retry-env-");
});

Deno.test("Issue #5972: a missing container runtime fails closed with no host fallback", async () => {
  const probe: ContainerRuntimeProbe = () =>
    Promise.resolve({ available: false, reason: "not found on PATH" });
  for (const platform of ["linux", "darwin", "windows"]) {
    const result = await detectContainerRuntimeForCommand({ platform, probe });
    assertEquals(result.success, false);
    assertEquals(result.data, undefined);
    assertStringIncludes(result.message, "No supported container runtime");
    assertStringIncludes(result.message, platform);
    assertStringIncludes(result.message, "no host fallback");
    assertStringIncludes(result.message, "not found on PATH");
    for (const c of candidatesForPlatform(platform as "linux")) {
      assertStringIncludes(result.message, c.displayName);
    }
  }
});

Deno.test("Issue #5972: the most recent work-on adder decides, so an untrusted actor's label is not trusted", async () => {
  const timeline = (adders: string[]) =>
    JSON.stringify(adders.map((login) => ({
      event: "labeled",
      label: { name: "work-on" },
      actor: { login },
    })));
  const check = (adders: string[]) =>
    wasLabelAddedByAllowedAuthor(
      REPO,
      41,
      "work-on",
      ["trusted-owner"],
      (args) => Promise.resolve(args[0] === "api" ? timeline(adders) : "[]"),
    );
  // The most recent adder decides, even after an earlier trusted add.
  assertEquals(await check(["trusted-owner", "mallory"]), false);
  assertEquals(await check(["mallory"]), false);
  // Positive control.
  assertEquals(await check(["mallory", "trusted-owner"]), true);
});

Deno.test("Issue #5972: the same admin-only finding is applied by the worker itself when its token has admin (control)", async () => {
  assert(isAdminOnlyRepoSettingsIssue(ADMIN_BODY));
  const setting: FakeSetting = { secretScanningOn: false };
  const result = await repairAdminOnlyFinding(
    REPO,
    ADMIN_BODY,
    adminDeps(ADMIN_ROLE, [], setting),
  );
  assert(result.ok, result.ok ? "" : result.error.message);
  assertEquals(setting.secretScanningOn, true);
});

Deno.test("Issue #5972: the production candidate scan holds only the dependency-blocked issue; the independent ones behind it stay claimable", async () => {
  const PREREQ = 100;
  const BLOCKED = 70;
  const INDEPENDENT = [71, 72];
  const open = new Set([PREREQ]);
  const bodies = new Map<number, string>([
    [BLOCKED, `Add the report.\n\nDepends on #${PREREQ}`],
    [71, "Add the first report."],
    [72, "Add the second report."],
  ]);
  const fetcher = fetcherFor(bodies, open);
  // The blocked issue is the oldest, so it is first in the queue.
  const issues = [BLOCKED, ...INDEPENDENT].map((number, i) => ({
    number,
    title: `Issue #${number}`,
    url: `https://github.com/${REPO}/issues/${number}`,
    assignees: [],
    labels: [{ name: "top-priority" }],
    createdAt: `2026-12-0${i + 1}T00:00:00Z`,
    author: { login: "trusted-owner" },
    milestone: null,
  }));
  const gh = (args: string[]): Promise<string> => {
    const command = args.join(" ");
    if (command.includes("issue list")) {
      return Promise.resolve(JSON.stringify(issues));
    }
    if (command.includes("issue view") && command.includes("title,body")) {
      return Promise.resolve(JSON.stringify({ title: "", body: "" }));
    }
    if (command.includes("timeline")) {
      return Promise.resolve(JSON.stringify([{
        event: "labeled",
        label: { name: "top-priority" },
        actor: { login: "trusted-owner" },
        created_at: "2026-12-01T00:00:00Z",
      }]));
    }
    return Promise.resolve("[]");
  };
  await withTempDir(async (dir) => {
    // The work dir sits inside `dir` so the approval-state store
    // (`${workDir}-approval-state`) resolves to `${dir}/work-approval-state`
    // and is removed with `dir` instead of leaking into the system temp dir.
    await Deno.mkdir(`${dir}/work`);
    const config = {
      ...buildDefaultWorkerConfig(),
      fleetPrSlots: 1,
      repos: [REPO],
      issueLabels: ["top-priority"],
      allowedAuthors: ["trusted-owner"],
      shuffleRepos: false,
      workDir: `${dir}/work`,
    };
    const scan = async () =>
      await collectLabelCandidates(
        REPO,
        config,
        {
          githubUser: "bot",
          ghCommandFn: gh,
          cache: new IssueCache(await Deno.makeTempDir({ dir }), 600),
        },
        [],
        [],
        fetcher,
        [],
      );

    const held = await scan();
    assertEquals(
      held.candidates.map((c) => c.number).sort(),
      INDEPENDENT,
      "a blocked issue at the head of the queue must not hold back the rest",
    );
    const entry = held.blockedDetails.find((b) => b.issueNumber === BLOCKED);
    assertEquals(entry?.reason, "dependency-blocked");
    assertEquals(held.blockedDetails.length, 1);

    // The prerequisite lands: the dependant becomes claimable with the rest.
    open.delete(PREREQ);
    const released = await scan();
    assertEquals(
      released.candidates.map((c) => c.number).sort(),
      [BLOCKED, ...INDEPENDENT].sort(),
    );
    assertEquals(released.blockedDetails, []);

    // Positive control: production wrote the approval-state store inside
    // `dir`, not as a sibling in the shared system temp directory.
    const stateStat = await Deno.stat(`${dir}/work-approval-state`);
    assertEquals(stateStat.isDirectory, true);
  }, "holiday-5972-queue-");
});

Deno.test("Issue #5972: the stalled-restart re-queue label decision keeps the pickup label, and the restart comment's wording says the branch is kept and names no needs-human", () => {
  // Kept labels are the canonical pickup spellings, not the repository's text.
  assertEquals(planRequeueLabel(["enhancement", "top-priority"]), {
    kept: "top-priority",
  });
  assertEquals(planRequeueLabel(["enhancement", "Work-On"]), {
    kept: "work-on",
  });
  // An issue with no pickup label is still re-queued, with idle-task.
  assertEquals(planRequeueLabel(["enhancement"]), { applied: "idle-task" });
  // Only an exact pickup label is kept: an attacker-shaped "top-priority-please" is not elevated to top-priority.
  assertEquals(planRequeueLabel(["top-priority-please", "needs-human"]), {
    applied: "idle-task",
  });

  const request: AbandonRestartRequest = {
    repo: "stSoftwareAU/VibeCoder",
    prNumber: 70,
    branchName: "issue-70-holiday-branch",
    baseBranch: "main",
  };
  // The forbidden label is in the input; the plan keeps only the pickup label.
  const label = planRequeueLabel(["top-priority", "needs-human"]);
  assertEquals(label, { kept: "top-priority" });
  const comment = buildStalledRestartIssueComment({
    request,
    detail: "has stalled: no progress since the last run",
    tried: "review-retry",
    label,
    restartNumber: 1,
  });
  assertStringIncludes(
    comment,
    "`issue-70-holiday-branch` is kept, not deleted",
  );
  assertStringIncludes(comment, "top-priority");
  assertStringIncludes(comment, "restart **1**");
  assertEquals(comment.includes("needs-human"), false, comment);
});

Deno.test("Issue #5972: a mint refusal whose cause carries a synthetic credential is redacted by the production provisioner, and its cause survives", async () => {
  // Built at runtime from fragments, so no source line holds a token literal.
  const ghToken = ["gh", "s_"].join("") + "Synthetic5972".padEnd(36, "x");
  const antKey = ["sk", "ant", "api03"].join("-") + "-" +
    "synthetic5972".padEnd(40, "y");
  // Drives the production provisioning path with the #5879 fixtures, as the
  // 401 refusal above does, and returns the refused run's reason.
  const refuseWith = (message: string) =>
    withTempDir(async (dir) => {
      const clock = new FakeClock(Date.UTC(2026, 11, 20));
      let runs = 0;
      const outcome = await provisionAgentGhCredential({
        managed: false,
        baseEnv: {},
        repository: REPO,
        phase: undefined,
        appConfig: {
          appId: "42",
          installationId: "7",
          privateKeyPath: "/nonexistent/app-key.pem",
        },
        warn: () => undefined,
        makeDir: async () => {
          const d = `${dir}/run-${++runs}`;
          await Deno.mkdir(d);
          return d;
        },
        deps: {
          clock,
          mintWrite: () => Promise.reject(new Error(message)),
          mintRead: () =>
            Promise.resolve<MintedRunToken>({
              token: `${SYNTHETIC_PREFIX}read-refused`,
              expiresAt: new Date(clock.now() + HOUR_MS),
              permissions: READ_PERMISSIONS,
            }),
          revoke: () => Promise.resolve(),
          probe: () => Promise.resolve({ kind: "valid" }),
          checkDefaultBranch: () =>
            Promise.resolve({ kind: "protected" as const }),
        },
      });
      assert(outcome.kind === "failed");
      return outcome.reason;
    }, "holiday-5972-mint-");

  const reason = await refuseWith(
    `HTTP 401 Bad credentials for ${ghToken} (provider ${antKey})`,
  );
  // Positive control: the production mint-failure reason was reached.
  assertStringIncludes(reason, "[AGENT_GH_TOKEN_MINT_FAILED]");
  assertStringIncludes(reason, "HTTP 401 Bad credentials");
  // The producer's mintFailedReason redacts the cause before embedding it, so
  // neither token reaches the refusal reason, and the placeholder marks the
  // redaction.
  assertEquals(reason.includes(ghToken), false);
  assertEquals(reason.includes(antKey), false);
  assertStringIncludes(reason, REDACTION_PLACEHOLDER);
  // Allowed control: a refusal carrying no credential is not masked.
  const plainReason = await refuseWith("HTTP 401 Bad credentials");
  assertStringIncludes(plainReason, "HTTP 401 Bad credentials");
  assertEquals(plainReason.includes(REDACTION_PLACEHOLDER), false);
});

Deno.test("Issue #5972: a relaunch after the held Claude pool token is spent mounts only the newly selected token, and ending one launch leaves a concurrent one's credentials (Issue #5973)", async () => {
  await withTempDir(async (dir) => {
    const TOKEN_1 = `${SYNTHETIC_PREFIX}pool-token-1`;
    const TOKEN_2 = `${SYNTHETIC_PREFIX}pool-token-2`;
    const BACKUP = `${SYNTHETIC_PREFIX}json-backup`;
    const BARE = `${SYNTHETIC_PREFIX}bare-backup`;
    const credentialDir = `${dir}/credentials`;
    for (const sub of ["gh", "claude", "codex", "deepseek"]) {
      await Deno.mkdir(`${credentialDir}/${sub}`, { recursive: true });
    }
    for (
      const [file, token] of [
        ["provider.env", TOKEN_1],
        ["provider-2.env", TOKEN_2],
      ]
    ) {
      const path = `${credentialDir}/claude/${file}`;
      await Deno.writeTextFile(path, `CLAUDE_CODE_OAUTH_TOKEN=${token}\n`);
      await Deno.chmod(path, 0o600);
    }
    await Deno.writeTextFile(
      `${credentialDir}/claude/backup.json`,
      JSON.stringify({ access_token: BACKUP }),
    );
    await Deno.writeTextFile(`${credentialDir}/claude/old-key`, BARE);
    await Deno.writeTextFile(`${dir}/config.json`, "{}");
    const environment: Record<string, string> = {
      HOME: dir,
      VIBE_CREDENTIAL_DIR: credentialDir,
      CONFIG_PATH: `${dir}/config.json`,
      WORK_DIR: `${dir}/work`,
    };
    const launch = (containerName: string, label: string) =>
      buildLaunchPlanForCommand(LAUNCHER_REPO_ROOT, containerName, {
        env: (name: string) => environment[name],
        probe: (candidate: { executable: string }) =>
          Promise.resolve({
            available: true,
            path: `/usr/bin/${candidate.executable}`,
          }),
        selectProviderToken: (tokens) =>
          tokens.find((token) => token.label === label) ?? null,
      });
    /** Every synthetic pool token readable through a plan's mounts. */
    const exposed = async (plan: ContainerLaunchPlan): Promise<string[]> => {
      const found: string[] = [];
      const walk = async (path: string): Promise<void> => {
        let info: Deno.FileInfo;
        try {
          info = await Deno.stat(path);
        } catch {
          return;
        }
        if (info.isDirectory) {
          for await (const entry of Deno.readDir(path)) {
            await walk(`${path}/${entry.name}`);
          }
          return;
        }
        const text = await Deno.readTextFile(path);
        for (const token of [TOKEN_1, TOKEN_2, BACKUP, BARE]) {
          if (text.includes(token)) found.push(token);
        }
      };
      for (const mount of plan.mounts) {
        // The checkout is this repository, whose sources name the literals.
        if (mount.volume || mount.source === LAUNCHER_REPO_ROOT) continue;
        await walk(mount.source);
      }
      return found;
    };

    // The first launch holds provider; its token is then spent, the run ends
    // as a quota pause and the launcher relaunches selecting provider-2.
    const first = await launch("vibe-holiday-1", "provider");
    assertEquals(await exposed(first), [TOKEN_1]);
    const relaunched = await launch("vibe-holiday-2", "provider-2");
    assertEquals(await exposed(relaunched), [TOKEN_2]);

    // The first launch's launcher exits and removes only its own copy.
    await removeStagedProviderCredentials(
      providerCredentialStageRoot(dir),
      "vibe-holiday-1",
    );
    assertEquals(await exposed(first), []);
    assertEquals(await exposed(relaunched), [TOKEN_2]);
  });
});
