/**
 * Unattended holiday soak regression (Issue #5972).
 *
 * Proves, across the real production paths, that an approved batch finishes
 * safely with nobody babysitting it: independent work completes, a blocked
 * dependant parks only itself, repeated no-progress timeouts change recovery,
 * restarts keep useful work, and a genuinely human-only action is parked rather
 * than falsely completed. It links the existing guarantees (#5895, #5892, #5971,
 * #5879, #5849, #5973) by driving their production functions with injected
 * clocks and fakes, and never re-implements them. No network, no real
 * credentials, no wall-clock sleeps.
 */

import {
  assert,
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import {
  decideSelfHealRecovery,
  type SelfHealAction,
  type SelfHealDecision,
  type SelfHealInput,
} from "../lib/self_heal_recovery.ts";
import type { ReleaseAttempt } from "../lib/heartbeat_storage.ts";
import { isDependencyBlocked } from "../lib/issue_finder_common.ts";
import type { IssueFetcher } from "../lib/issue_dependencies.ts";
import {
  ADMIN_REPAIR_BLOCKER_RECHECK_DAYS,
  isAdminOnlyRepoSettingsIssue,
} from "../lib/admin_only_finding.ts";
import {
  type MintedRunToken,
  provisionAgentGhCredential,
} from "../lib/agent_run_credential.ts";
import {
  candidatesForPlatform,
  type ContainerRuntimeProbe,
} from "../lib/container_runtime.ts";
import { detectContainerRuntimeForCommand } from "../commands/container_runtime_detect.ts";
import { wasLabelAddedByAllowedAuthor } from "../lib/issue_query.ts";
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
const SECRET_PREFIX = "synthetic-5972-";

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

const ADMIN_BODY =
  "<!-- finding-id: BP-REPO-SECRET-SCANNING-OFF -->\n\n## Suggested fix\n\n" +
  "Repository admin action — the worker cannot change repository settings.";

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

type Outcome = "pending" | "completed" | "parked";
interface Item {
  number: number;
  outcome: Outcome;
  completedAtHour?: number;
  claims: number;
  attempts: ReleaseAttempt[];
  notBeforeHour: number;
}

const ALLOWED: readonly SelfHealAction[] = [
  "proceed",
  "resume",
  "defer-external",
  "decompose",
  "narrow-scope",
];

Deno.test("Issue #5972: a 14-day unattended batch converges with no false success and no hand-off", async () => {
  const PREREQ = 100;
  const bodies = new Map<number, string>([
    [PREREQ, "The prerequisite."],
    [3, `Add the report.\n\nDepends on #${PREREQ}`],
  ]);
  const open = new Set([PREREQ]);
  const fetcher = fetcherFor(bodies, open);
  const clock = new FakeClock(Date.UTC(2026, 11, 20));
  const start = clock.now();

  const mk = (number: number, attempts: ReleaseAttempt[] = []): Item => ({
    number,
    outcome: "pending",
    claims: 0,
    attempts,
    notBeforeHour: 0,
  });
  // 1, 2 independent; 3 depends; 4/5 repeat no-progress timeouts (with and
  // without a planning hand-off); 6 restarted; 7 externally stalled; 8 human-only.
  const items = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => mk(n));
  items[5]!.attempts = [
    noProgressTimeout(FP_A),
    noProgressTimeout(FP_B),
    stall("scheduled-release", FP_B),
  ];
  const decisions: Array<{ number: number; decision: SelfHealDecision }> = [];
  const reasons: string[] = [];
  const blockedLog: Array<{ hour: number; blocked: boolean }> = [];
  const splitAfter = new Map<number, number>();
  let rechecks = 0;
  let ticks = 0;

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
    ticks++;
    clock.advance(start + hour * HOUR_MS - clock.now());
    if (hour >= PREREQ_CLOSES_AT_HOUR) open.delete(PREREQ);
    for (const item of items) {
      if (item.outcome === "completed" || hour < item.notBeforeHour) continue;
      const done = () => {
        item.outcome = "completed";
        item.completedAtHour = hour;
      };
      switch (item.number) {
        case 3: {
          const blocked = await isDependencyBlocked(REPO, 3, fetcher);
          blockedLog.push({ hour, blocked });
          if (!blocked) {
            item.claims++;
            done();
          }
          break;
        }
        case 4:
        case 5: {
          item.claims++;
          item.attempts.push(noProgressTimeout(FP_A));
          const d = decide(item, item.number === 4);
          if (d.action === "decompose" || d.action === "narrow-scope") {
            splitAfter.set(item.number, item.attempts.length);
            done();
          }
          break;
        }
        case 6: {
          item.claims++;
          const d = decide(item, true);
          if (d.action === "resume") done();
          break;
        }
        case 7: {
          item.claims++;
          if (item.attempts.length === 0) {
            item.attempts.push(stall("rate-limit"));
            const d = decide(item, true);
            assertEquals(d.action, "defer-external");
            item.notBeforeHour = hour + 24;
          } else {
            done();
          }
          break;
        }
        case 8: {
          assert(isAdminOnlyRepoSettingsIssue(ADMIN_BODY));
          item.outcome = "parked";
          item.notBeforeHour = hour + ADMIN_REPAIR_BLOCKER_RECHECK_DAYS * 24;
          rechecks++;
          reasons.push("repository admin action, rechecked weekly");
          break;
        }
        default:
          item.claims++;
          done();
      }
    }
  }

  const byNumber = (n: number) => items.find((i) => i.number === n)!;
  // Independent work is claimed on day 0 and never waits behind the dependant.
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
  assertEquals(byNumber(4).claims, 2);
  // Restart keeps the preserved work fingerprint and resumes.
  const restart = decisions.find((d) => d.number === 6)!.decision;
  assertEquals(restart.action, "resume");
  assertEquals(restart.latestFingerprint, FP_B);
  // Human-only: parked, rechecked at the documented cadence, never completed.
  assertEquals(byNumber(8).outcome, "parked");
  assertEquals(byNumber(8).completedAtHour, undefined);
  assertEquals(
    rechecks,
    Math.floor(HOLIDAY_HOURS / (ADMIN_REPAIR_BLOCKER_RECHECK_DAYS * 24)) + 1,
  );
  for (const n of [1, 2, 3, 4, 5, 6, 7]) {
    assertEquals(byNumber(n).outcome, "completed", `issue ${n}`);
  }
  // Bounded, and every action stays inside the recovery vocabulary.
  assertEquals(ticks, HOLIDAY_HOURS / TICK_HOURS + 1);
  for (const { decision } of decisions) {
    assert(ALLOWED.includes(decision.action));
  }
  assertEquals(
    JSON.stringify([decisions, reasons]).includes("needs-human"),
    false,
  );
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
      const token = `${SECRET_PREFIX}write-${++writes}`;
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
    const read =
      (permissions: Record<string, string> = READ_PERMISSIONS) => () => {
        const token = `${SECRET_PREFIX}read-${writes}`;
        minted.push(token);
        return Promise.resolve<MintedRunToken>({
          token,
          expiresAt: expiresAt(),
          permissions,
        });
      };
    let runs = 0;
    const provision = (deps: {
      mintWrite: () => Promise<MintedRunToken>;
      mintRead: () => Promise<MintedRunToken>;
    }) =>
      provisionAgentGhCredential({
        baseEnv: {},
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
            return Promise.resolve();
          },
          probe: () => Promise.resolve({ kind: "valid" }),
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

    // Over-wide tokens are refused, never launched, and never echoed.
    const wideCases: Array<[string, Partial<MintedRunToken>]> = [
      ["extra repository", { repositories: [REPO, "acme/other"] }],
      ["permission above ceiling", {
        permissions: { ...CAPPED_PERMISSIONS, administration: "write" },
      }],
    ];
    for (const [label, wide] of wideCases) {
      const outcome = await provision({
        mintWrite: write(wide),
        mintRead: read(),
      });
      assert(outcome.kind === "failed", label);
      assertStringIncludes(outcome.reason, "AGENT_GH_TOKEN_MINT_FAILED");
      assert(!outcome.reason.includes(SECRET_PREFIX), label);
    }
    // A read token that carries write permission is refused too.
    const wideRead = await provision({
      mintWrite: write(),
      mintRead: read({ ...READ_PERMISSIONS, contents: "write" }),
    });
    assert(wideRead.kind === "failed");
    assert(!wideRead.reason.includes(SECRET_PREFIX));
    const earlierToken = `${SECRET_PREFIX}write-${writes}`;
    const earlierTokens = [...minted];
    // Every token minted by a refused run was revoked, never left live.
    assert(earlierTokens.length > 0);
    for (const t of earlierTokens) assert(revoked.includes(t), "revoked");

    // The retry mints fresh tokens for the same one repository.
    const retry = await provision({ mintWrite: write(), mintRead: read() });
    assert(retry.kind === "provisioned");
    try {
      const fresh = retry.env["GH_TOKEN"]!;
      assertStringIncludes(fresh, SECRET_PREFIX);
      assertNotEquals(fresh, earlierToken);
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
    assert(warnings.every((w) => !w.includes(SECRET_PREFIX)));
  }, "holiday-5972-");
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
    assert(!/natively|run on the host instead/i.test(result.message));
    for (const c of candidatesForPlatform(platform as "linux")) {
      assertStringIncludes(result.message, c.displayName);
    }
  }
});

Deno.test("Issue #5972: an untrusted actor cannot make a split child privileged work", async () => {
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
