/**
 * Which provider wrote and which reviewed each PR (Issue #5846), from records
 * on disk through the snapshot to the report. No model or network is used.
 */
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildLifecycleEvent,
  type LifecycleEventInput,
  serialiseLifecycleEvent,
} from "../lib/lifecycle_ledger.ts";
import { buildPrCompletionReport } from "../lib/pr_completion_report.ts";
import { collectPrCompletionSnapshot } from "../lib/pr_completion_snapshot.ts";
import {
  buildProviderPairingReport,
  providerEvidenceFromLifecycle,
  providerEvidenceFromReviewRound,
  type PrProviderEvidence,
} from "../lib/pr_provider_pairing.ts";

const REPO = "org/repo";
const AT = "2026-12-10T00:00:00Z";
const assignment = (n: number) =>
  `3f2c9a1e-4b5d-4c6e-8f70-1a2b3c4d5e${String(n).padStart(2, "0")}`;

type Extra = Record<string, unknown>;
const event = (extra: Extra) =>
  buildLifecycleEvent({
    runId: "run-1",
    host: "host-a",
    repo: REPO,
    recordedAt: AT,
    ...extra,
  } as unknown as LifecycleEventInput);
const opened = (n: number, prNumber = n) =>
  event({
    kind: "outcome",
    assignmentId: assignment(n),
    issueNumber: n,
    outcome: "pr_opened",
    prNumber,
  });
const ran = (n: number, provider: string, index: number, extra: Extra = {}) =>
  event({
    kind: "invocation",
    assignmentId: assignment(n),
    invocationIndex: index,
    attempt: index,
    role: "manager",
    provider,
    result: "success",
    ...extra,
  });

/** The one report row for PR `prNumber`, from ledger events and reviews. */
function pairingOf(
  events: ReturnType<typeof event>[],
  reviewers: (string | null)[],
  work = { repairs: 0, reviews: reviewers.length },
  prNumber = 1,
) {
  const reviews: PrProviderEvidence[] = reviewers.map((provider) => ({
    repo: REPO,
    prNumber,
    role: "review",
    provider,
  }));
  return buildProviderPairingReport(
    [{ repo: REPO, prNumber, ...work }],
    [...providerEvidenceFromLifecycle(events), ...reviews],
  );
}

Deno.test("provider pairing - different, same and mixed providers are told apart (Issue #5846)", () => {
  for (
    const [implementers, reviewers, pairing, pair] of [
      [["claude"], ["codex"], "different", "claude -> codex"],
      [["claude", "claude"], ["claude"], "same", "claude -> claude"],
      [["codex", "claude"], ["claude"], "mixed", "claude+codex -> claude"],
      [["claude"], ["codex", "claude"], "mixed", "claude -> claude+codex"],
    ] as const
  ) {
    const report = pairingOf(
      [opened(1), ...implementers.map((id, i) => ran(1, id, i + 1))],
      [...reviewers],
    );
    assertEquals(report.prs[0]!.pairing, pairing, pair);
    assertEquals(report.pairs, { [pair]: 1 });
    assertEquals(report.gaps, {});
  }
});

Deno.test("provider pairing - a fallback is credited to the provider that served the run", () => {
  const report = pairingOf([
    opened(1),
    ran(1, "claude", 1, { result: "failure", usage: "unknown" }),
    ran(1, "codex", 2),
  ], ["claude"]);
  assertEquals(report.pairs, { "codex -> claude": 1 });

  // A failed launch that spent tokens may have edited files, so it counts.
  const spent = pairingOf([
    opened(1),
    ran(1, "claude", 1, { result: "failure", usage: "known" }),
    ran(1, "codex", 2),
  ], ["claude"]);
  assertEquals(spent.prs[0]!.pairing, "mixed");
});

Deno.test("provider pairing - the run's own pre-PR reviewer is not an implementer", () => {
  const report = pairingOf([
    opened(1),
    ran(1, "claude", 1),
    ran(1, "codex", 2, { role: "reviewer" }),
  ], ["codex"]);
  assertEquals(report.pairs, { "claude -> codex": 1 });
});

Deno.test("provider pairing - anything unrecorded is unknown and says which part", () => {
  const events = [opened(1), ran(1, "claude", 1)];
  const gapsOf = (report: ReturnType<typeof pairingOf>) => {
    assertEquals(report.counts, {
      different: 0,
      same: 0,
      mixed: 0,
      unknown: 1,
    });
    assertEquals(report.pairs, {});
    return report.prs[0]!.gaps;
  };
  assertEquals(gapsOf(pairingOf([], ["codex"])), [
    "implementation-provider-not-recorded",
  ]);
  assertEquals(
    gapsOf(pairingOf([opened(1), ran(1, "unknown", 1)], ["codex"])),
    ["implementation-provider-not-recorded"],
  );
  assertEquals(gapsOf(pairingOf(events, [])), ["no-review-recorded"]);
  assertEquals(gapsOf(pairingOf(events, [null])), [
    "review-provider-not-recorded",
  ]);
  // The audit journal proves work that no provider record covers.
  assertEquals(
    gapsOf(pairingOf(events, ["codex"], { repairs: 1, reviews: 1 })),
    ["repair-provider-not-recorded"],
  );
  assertEquals(
    gapsOf(pairingOf(events, ["codex"], { repairs: 0, reviews: 2 })),
    ["review-provider-not-recorded"],
  );
  const repaired = event({
    kind: "follow_on",
    assignmentId: assignment(1),
    followOn: "ci_fix",
    attempt: 1,
    prNumber: 1,
  });
  assertEquals(gapsOf(pairingOf([...events, repaired], ["codex"])), [
    "repair-provider-not-recorded",
  ]);
});

Deno.test("provider pairing - one assignment's providers are not guessed between its PRs", () => {
  const two = [opened(1, 1), opened(1, 2)];
  const split = pairingOf(
    [...two, ran(1, "claude", 1), ran(1, "codex", 2)],
    ["codex"],
  );
  assertEquals(split.prs[0]!.gaps, ["implementation-provider-not-recorded"]);
  const single = pairingOf([...two, ran(1, "claude", 1)], ["codex"]);
  assertEquals(single.pairs, { "claude -> codex": 1 });
});

Deno.test("provider pairing - a review is credited to the attempt that posted it", () => {
  const attempt = (n: number, provider: string) => ({
    attempt: n,
    provider,
    model: null,
    effort: null,
    stream: "s",
  });
  assertEquals(
    providerEvidenceFromReviewRound(
      { attempts: [attempt(1, "claude"), attempt(2, "codex")] },
      [
        { repo: REPO, number: 1, attempt: 2 },
        { repo: REPO, number: 2, attempt: 3 },
      ],
    ).map((e) => [e.prNumber, e.provider]),
    [[1, "codex"], [2, null]],
  );
});

Deno.test("provider pairing - ledgers and review rounds on disk reach the report", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const ledger = `${dir}/ledger.jsonl`;
    await Deno.writeTextFile(
      ledger,
      [opened(1), ran(1, "claude", 1), opened(2), ran(2, "codex", 1)]
        .map((e) => serialiseLifecycleEvent(e) + "\n").join(""),
    );
    const round = `${dir}/rounds/20261210-010000`;
    await Deno.mkdir(round, { recursive: true });
    await Deno.writeTextFile(
      `${round}/review-run.json`,
      JSON.stringify({
        round: "20261210-010000",
        attempts: [{ attempt: 1, provider: "codex" }],
      }),
    );
    await Deno.writeTextFile(
      `${round}/posted.jsonl`,
      [1, 2, 99].map((number) =>
        JSON.stringify({ repo: "Org/Repo", number, attempt: 1 }) + "\n"
      ).join(""),
    );
    const pull = (number: number) => ({
      number,
      title: `PR ${number}`,
      body: "",
      state: "open",
      created_at: "2026-12-09T00:00:00Z",
      updated_at: "2026-12-09T00:00:00Z",
      merged_at: null,
      closed_at: null,
      merge_commit_sha: null,
      base: { ref: "main" },
      head: { ref: `issue-${number}`, sha: `sha${number}` },
      labels: [],
      user: { id: 7, login: "vibe-coder" },
    });
    const collect = (sources: boolean) =>
      collectPrCompletionSnapshot({
        repos: [REPO],
        cohort: {
          start: "2026-12-08T00:00:00Z",
          end: "2026-12-11T00:00:00Z",
          observedAt: "2026-12-12T00:00:00Z",
        },
        auditDirs: [],
        expected: {
          components: ["worker"],
          revision: "rev1",
          policyFingerprint: "a".repeat(64),
          maxHeartbeatAgeHours: 24,
        },
        ...(sources
          ? { lifecycleLedgers: [ledger], reviewRunDirs: [`${dir}/rounds`] }
          : {}),
        gh: (path) =>
          Promise.resolve(
            path === `repos/${REPO}`
              ? { default_branch: "main" }
              : /\/pulls\?/.test(path)
              ? /[?&]page=1(&|$)/.test(path) || !/page=/.test(path)
                ? [pull(2), pull(1)]
                : []
              : /check-runs/.test(path)
              ? { total_count: 0, check_runs: [] }
              : /actions\/runs/.test(path)
              ? { total_count: 0, workflow_runs: [] }
              : [],
          ),
      });
    const { providerPairing } = buildPrCompletionReport(
      (await collect(true)).input,
    );
    assertEquals(providerPairing.pairs, {
      "claude -> codex": 1,
      "codex -> codex": 1,
    });
    assertEquals(providerPairing.counts, {
      different: 1,
      same: 1,
      mixed: 0,
      unknown: 0,
    });

    const bare = await collect(false);
    assertEquals(
      buildPrCompletionReport(bare.input).providerPairing.counts.unknown,
      2,
    );
    const notes = bare.coverageNotes.join("\n");
    assertStringIncludes(notes, "the provider that wrote each PR is unknown");
    assertStringIncludes(
      notes,
      "the provider that reviewed each PR is unknown",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
