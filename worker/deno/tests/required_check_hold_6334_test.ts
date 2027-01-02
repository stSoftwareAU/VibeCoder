/**
 * Tests for the required-check hold (Issue #6334).
 *
 * When all that is left on an issue is a required status check only a
 * repository administrator can configure, the worker holds the issue naming the
 * check, and discovery releases it once a read-only lookup shows the check is
 * required on the default branch.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  buildExternalActionHoldLine,
  externalActionHoldMarker,
  externalActionHolds,
} from "../lib/external_action_hold.ts";
import { recordBlockedCriteriaDependencies } from "../lib/blocked_criteria_dependencies.ts";
import {
  isUnknownEvidence,
  requiredCheckWait,
  requiredCheckWaits,
} from "../lib/mixed_verification_intake.ts";
import {
  buildWorkerRecordBlock,
  isRequiredCheckName,
} from "../lib/worker_record_block.ts";
import { closeIssuesForMergedPrs } from "../lib/pr_issue_linking.ts";
import { ensureIssueClosedIfPrMerged } from "../lib/issue_lifecycle.ts";
import {
  configureDecisionWarnStore,
  resetDecisionWarnings,
} from "../lib/decision_warn_dedup.ts";
import { isIssueTimeDeferred, isTimeDeferred } from "../lib/time_deferral.ts";
import {
  createIssueFetcher,
  memoiseIssueFetcher,
  seedIssueFetcherFromListing,
} from "../lib/issue_finder_common.ts";
import { createDiagnosticIssueFetcher } from "../lib/diagnose_issue.ts";
import { readRequiredCheckNames } from "../lib/required_branch_checks_4613.ts";
import { workOnIssueHandleNoChanges } from "../lib/phases/handle_no_changes_phase.ts";
import { workOnIssueDeclaredHandoff } from "../lib/phases/declared_handoff_phase.ts";
import {
  detectRequiredCheckWait,
  holdForRequiredCheck,
} from "../lib/required_check_wait.ts";
import { redactSecrets } from "../lib/secret_redaction.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import type { IssueContext, PhaseState } from "../lib/issue_worker_types.ts";
import type { GitHubClient, Logger } from "../types.ts";
import { findOldestIssue } from "../lib/find_oldest_issue.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { createDiagnostics } from "../lib/issue_finder_logger.ts";

const ORIGINAL = "Original body";
const NOW = 1_800_000_000_000;
const COMMENTS_URL = "repos/org/repo/issues/42/comments?per_page=100&page=1";

const A = [
  "`Cargo Quality Gate` must be a required status check — reason: both ruleset PUT requests returned HTTP 404; administration access is unavailable. The runbook documents the required changes.",
  "Delete the `Run tests` step from `quality` — reason: removing it before the required coverage check is verified would remove required test enforcement; the workflow and validator remain unchanged.",
  "Keep one Build binary assertion — reason: the replacement Build binary assertion remains pending with workflow deduplication after the required-check prerequisite.",
];
const B = [
  "Make the quality check block merges — reason: the Spec reviewer independently confirmed both rulesets still omit `Quality`; both configuration writes were refused, so the check runs but is not required.",
  "A failing run blocks the merge — reason: failure and missing/skipped-outcome refusal are verified; merge blocking remains unenforced and unproved until both rulesets require `Quality`.",
];
const MANUAL = "Rotate the key — reason: external: an operator must rotate it";

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

Deno.test("requiredCheckWaits - the reported entries wait and stay owed (Issue #6334)", () => {
  assertEquals(requiredCheckWaits(A), [
    { check: "Cargo Quality Gate" },
    {},
    {},
  ]);
  assertEquals(requiredCheckWaits(B), [
    { check: "Quality" },
    { check: "Quality" },
  ]);
  for (const entry of [...A, ...B]) assert(!isUnknownEvidence(entry), entry);
});

Deno.test("requiredCheckWait - the explicit form, with its control", () => {
  assertEquals(
    requiredCheckWait("x — reason: external: required check `CI / build`"),
    { check: "CI / build" },
  );
  assertEquals(
    requiredCheckWait("x — reason: **External:** Required Check `gate`"),
    { check: "gate" },
  );
  assertEquals(
    requiredCheckWait("x — reason: external: required check `<gate>`"),
    undefined,
  );
  assertEquals(
    requiredCheckWait("x — reason: external: an operator restarts it"),
    undefined,
  );
});

Deno.test("requiredCheckWait - repository administration must configure it", () => {
  assertEquals(
    requiredCheckWait(
      "`Quality` must be a required status check — reason: external: " +
        "repository administration must configure branch protection",
    ),
    { check: "Quality" },
  );
});

Deno.test("requiredCheckWait - unfinished work, blocked and sibling-alone stay unclaimed", () => {
  const refused = "Require `gate` in the ruleset — reason: ";
  assertEquals(
    requiredCheckWait(`${refused}both configuration writes were refused`),
    { check: "gate" },
  );
  assertEquals(
    requiredCheckWait(
      "The ruleset is updated — reason: both configuration writes were refused",
    ),
    {},
  );
  assertEquals(
    requiredCheckWait(
      `${refused}tests not yet written and both writes were refused`,
    ),
    undefined,
  );
  assertEquals(
    requiredCheckWait(`${refused}blocked: #7 — the writes were refused`),
    undefined,
  );
  assertEquals(
    requiredCheckWait("x — reason: evidence only, ruleset — evidence: refused"),
    undefined,
  );
  assertEquals(requiredCheckWaits([A[1]!]), [undefined]);
});

Deno.test("requiredCheckWait - hostile inputs do not match (ReDoS guard)", () => {
  const pad = (unit: string) => unit.repeat(5_000);
  for (
    const entry of [
      `x — reason: external: required check ${pad("`")}`,
      `x — reason: ${pad("required ")}`,
      `ruleset — reason: ${pad("writes were ")}`,
      `ruleset — reason: ${pad("administrator ")}`,
      `ruleset — reason: ${pad("requires a ")}`,
    ]
  ) {
    assertEquals(requiredCheckWait(entry), undefined);
  }
  assertEquals(
    requiredCheckWait(
      `ruleset ${pad("`a ")} — reason: both writes were refused`,
    ),
    {},
  );
  assertEquals(
    requiredCheckWaits([B[0]!, `x — reason: ${pad("until required a ")}`])[1],
    undefined,
  );
});

// ---------------------------------------------------------------------------
// Both merged-PR closers
// ---------------------------------------------------------------------------

function makeLogger(): Logger {
  const noop = () => {};
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
}

interface Store {
  body: string;
  comments: { body: string; user: { login: string } }[];
  writes: string[];
  gh: (args: string[]) => Promise<string>;
}

function closerStore(entries: string[]): Store {
  const prBody = "## Acceptance Criteria\n\n" +
    entries.map((e) => `- **missing** — ${e}\n`).join("") + "\nCloses #42\n";
  const pr = {
    number: 100,
    title: "Work (Issue #42)",
    state: "MERGED",
    mergeCommit: { oid: "abc123" },
    baseRefName: "Develop",
    headRefName: "issue-42-work",
    mergedAt: "2026-10-03T21:00:00Z",
    body: prBody,
  };
  const store: Store = {
    body: ORIGINAL,
    comments: [],
    writes: [],
    gh: (args) => {
      const flag = (name: string) => args[args.indexOf(name) + 1]!;
      const joined = args.join(" ");
      if (args[1] === COMMENTS_URL) {
        return Promise.resolve(JSON.stringify(store.comments));
      }
      if (args[0] === "issue" && args[1] === "view") {
        return Promise.resolve(JSON.stringify(
          flag("--json") === "body" ? { body: store.body } : {
            state: "OPEN",
            labels: [],
            createdAt: "2026-10-01T00:00:00Z",
            milestone: null,
          },
        ));
      }
      if (
        args[0] === "issue" && args[1] === "edit" && args.includes("--body")
      ) {
        store.writes.push("edit");
        store.body = flag("--body");
      }
      if (args[0] === "issue" && args[1] === "comment") {
        store.writes.push("comment");
        store.comments.push({
          body: flag("--body"),
          user: { login: "fleet-bot" },
        });
      }
      if (args[0] === "pr" && args[1] === "list") {
        return Promise.resolve(JSON.stringify([pr]));
      }
      if (args[0] === "pr" && args[1] === "view") {
        return Promise.resolve(JSON.stringify(pr));
      }
      if (args[0] === "api" && (args[1] ?? "").includes("/comments")) {
        return Promise.resolve("[]");
      }
      if (joined.includes(".default_branch")) {
        return Promise.resolve("Develop\n");
      }
      if (joined.includes("/compare/")) {
        return Promise.resolve(JSON.stringify({ status: "behind" }));
      }
      return Promise.resolve("");
    },
  };
  return store;
}

const CLOSERS: [string, (s: Store) => Promise<unknown>][] = [
  ["ensureIssueClosedIfPrMerged", (s) => {
    resetDecisionWarnings();
    configureDecisionWarnStore(undefined);
    return ensureIssueClosedIfPrMerged("org/repo", 42, 100, "testbot", {
      ghCommandFn: s.gh,
      logger: makeLogger(),
    });
  }],
  ["closeIssuesForMergedPrs", (s) =>
    closeIssuesForMergedPrs(
      ["org/repo"],
      "bot-user",
      s.gh,
      "planning",
      undefined,
      {
        verifyMergeLandedFn: () =>
          Promise.resolve({
            landed: true,
            via: "milestone-route-open",
            mergeCommit: "abc123",
            baseRefName: "milestone/42-work",
          }),
        logger: makeLogger(),
        logFn: () => {},
      },
    )],
];

/**
 * The closers resolve the fleet from `GITHUB_USER`. `Deno.env.get` is replaced
 * in this test worker only, never the shared process environment.
 */
async function asFleet(fn: () => Promise<unknown>): Promise<void> {
  const realGet = Deno.env.get;
  Deno.env.get = (name) =>
    name === "GITHUB_USER" ? "fleet-bot" : realGet.call(Deno.env, name);
  try {
    await fn();
  } finally {
    Deno.env.get = realGet;
  }
}

const line = (check?: string) => buildExternalActionHoldLine(100, check);

/** The comment is the manual-release text, with no required-check wording. */
function assertPlainComment(comment: string) {
  assertStringIncludes(
    comment,
    "Once the step is done, delete the line " +
      "`Awaiting external action from #100` from the worker record block",
  );
  assertStringIncludes(comment, "a deletion by anyone else is written back.");
  assert(!comment.includes("resumes the issue by itself"));
  assert(!comment.includes("names a required check"));
}

for (const [name, close] of CLOSERS) {
  for (
    const [label, entries, lines] of [
      ["set A", A, [line("Cargo Quality Gate")]],
      ["set B", B, [line("Quality")]],
      [
        "the explicit form",
        ["x — reason: external: required check `gate`"],
        [line("gate")],
      ],
      ["a check and a manual operation", [B[0]!, MANUAL], [line()]],
    ] as const
  ) {
    Deno.test(`${name} - ${label}: one hold and one comment, idempotent (Issue #6334)`, async () => {
      const store = closerStore([...entries]);
      await asFleet(() => close(store));
      assertEquals(
        store.body,
        `${ORIGINAL}\n\n${buildWorkerRecordBlock(lines)}`,
      );
      assertEquals(store.comments.length, 1);
      const comment = store.comments[0]!.body;
      if (label === "a check and a manual operation") {
        assertPlainComment(comment);
      } else {
        assertStringIncludes(comment, "resumes the issue by itself");
      }
      const writes = [...store.writes];
      await asFleet(() => close(store));
      assertEquals(store.writes, writes);
    });
  }

  for (
    const [label, entries] of [
      ["a sibling without the refusal", [A[1]!]],
      ["unfinished work beside the refusal", [
        B[0]!,
        "y — reason: tests not yet written",
      ]],
    ] as const
  ) {
    Deno.test(`${name} - ${label} stays doable (Issue #6334)`, async () => {
      const store = closerStore([...entries]);
      await close(store);
      assertEquals(store.body, ORIGINAL);
      assertEquals(store.writes, []);
    });
  }
}

Deno.test("an unusable explicit name beside a named one leaves only the plain line (Issue #6334)", async () => {
  const store = closerStore([
    "x — reason: external: required check `Quality`",
    "y — reason: external: required check `<gate>`",
  ]);
  await asFleet(() => CLOSERS[0]![1](store));
  assertEquals(
    store.body,
    `${ORIGINAL}\n\n${buildWorkerRecordBlock([line()])}`,
  );
  assertEquals(store.comments.length, 1);
  assertPlainComment(store.comments[0]!.body);
  const { gh } = checksGh(store.body, () => ["Quality"]);
  assert(
    await isIssueTimeDeferred(createIssueFetcher(gh), "org/repo", 42, NOW),
  );
});

Deno.test("a mixed hold's line deleted by an untrusted login is written back (Issue #6334)", async () => {
  const held = `${ORIGINAL}\n\n${buildWorkerRecordBlock([line()])}`;
  const edit = (login: string, time: string, diff: string) => ({
    editedAt: `2026-12-22T${time}Z`,
    diff,
    editor: { __typename: "User", login },
  });
  const history = [
    edit("mallory", "12:00:00", ORIGINAL),
    edit("fleet-bot", "11:00:00", held),
  ];
  const store = closerStore([]);
  store.comments.push({
    body: externalActionHoldMarker(100),
    user: { login: "fleet-bot" },
  });
  const result = await recordBlockedCriteriaDependencies(
    "org/repo",
    42,
    [B[0]!, MANUAL],
    (args) =>
      args[1] === "graphql"
        ? Promise.resolve(JSON.stringify({
          data: {
            repository: {
              issue: {
                userContentEdits: {
                  totalCount: history.length,
                  nodes: history,
                },
                timelineItems: { totalCount: 0, nodes: [] },
              },
            },
          },
        }))
        : store.gh(args),
    100,
    { fleetAuthors: ["fleet-bot"] },
    ["fleet-bot"],
  );
  assertEquals(result.externalHold?.state, "restored");
  assertEquals(store.body, held);
  assertEquals(store.writes, ["edit"]);
});

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const held = (...lines: string[]) =>
  `${ORIGINAL}\n\n${buildWorkerRecordBlock(lines)}`;

type Where = "ruleset" | "classic";

/** A read-only fake of the repository, rules and branch endpoints. */
function checksGh(
  body: string,
  required: () => string[],
  where: Where = "ruleset",
) {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    const endpoint = args[1] ?? "";
    if (args[0] === "issue") {
      return Promise.resolve(JSON.stringify({ body }));
    }
    if (endpoint === "repos/org/repo") {
      return Promise.resolve(JSON.stringify({ default_branch: "main" }));
    }
    if (endpoint.startsWith("repos/org/repo/rules/branches/main")) {
      return Promise.resolve(JSON.stringify([
        where === "ruleset"
          ? [{
            type: "required_status_checks",
            parameters: {
              required_status_checks: required().map((context) => ({
                context,
                integration_id: 15368,
              })),
            },
          }]
          : [],
      ]));
    }
    if (endpoint === "repos/org/repo/branches/main") {
      return Promise.resolve(JSON.stringify({
        protection: {
          required_status_checks: {
            contexts: where === "classic" ? required() : [],
            checks: [],
          },
        },
      }));
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  return { gh, calls };
}

for (const where of ["ruleset", "classic"] as const) {
  Deno.test(`discovery - held until the check is required by ${where}, read-only (Issue #6334)`, async () => {
    const body = held(line("Quality"));
    for (
      const [required, deferred] of [
        [["other"], true],
        [["Quality", "other"], false],
      ] as const
    ) {
      const { gh, calls } = checksGh(body, () => [...required], where);
      for (
        const fetcher of [
          createIssueFetcher(gh),
          memoiseIssueFetcher(createIssueFetcher(gh)),
          seedIssueFetcherFromListing(
            createIssueFetcher(gh),
            () => undefined,
            gh,
          ),
          createDiagnosticIssueFetcher(gh),
        ]
      ) {
        assertEquals(
          await isIssueTimeDeferred(fetcher, "org/repo", 42, NOW),
          deferred,
        );
      }
      assert(
        calls.every((c) => !c.includes("-X") && !c.includes("--method")),
        "only GETs",
      );
      assert(calls.every((c) => c[0] !== "issue" || c[1] === "view"));
    }
    assert(isTimeDeferred(body, NOW), "the pure form stays conservative");
  });
}

Deno.test("discovery - every named check is needed, and a manual line keeps the hold (Issue #6334)", async () => {
  const two = held(line("a"), line("b"));
  assertEquals(externalActionHolds(two).length, 2);
  const deferred = (body: string, required: string[]) =>
    isIssueTimeDeferred(
      createIssueFetcher(checksGh(body, () => required).gh),
      "org/repo",
      42,
      NOW,
    );
  assert(await deferred(two, ["a"]));
  assert(!await deferred(two, ["a", "b"]));
  assert(await deferred(held(line("a"), line()), ["a"]));
  assert(
    await deferred(
      held(line("a"), "Deferred until 2099-01-01T00:00:00Z"),
      ["a"],
    ),
  );
});

Deno.test("discovery - a failed or malformed read keeps the hold and is reported (Issue #6334)", async () => {
  const body = held(line("Quality"));
  for (
    const answer of [
      () => Promise.reject(new Error("HTTP 502")),
      () => Promise.resolve("{}"),
    ]
  ) {
    const reports: string[] = [];
    const fetcher = createIssueFetcher((args) =>
      args[0] === "issue" ? Promise.resolve(JSON.stringify({ body })) : answer()
    );
    assert(
      await isIssueTimeDeferred(
        fetcher,
        "org/repo",
        42,
        NOW,
        (m) => reports.push(m),
      ),
    );
    assertEquals(reports.length, 1);
    assertStringIncludes(reports[0]!, "stays held");
  }
  const noLookup = { getIssueBody: () => Promise.resolve(body) };
  assert(await isIssueTimeDeferred(noLookup, "org/repo", 42, NOW));
});

for (const tier of ["low-priority", "work-on"] as const) {
  Deno.test(`discovery - unrelated ${tier} work keeps its tier while a dependency is held (Issue #6334)`, async () => {
    const issue = (
      number: number,
      label: string,
      month: string,
      body: string,
    ) => ({
      number,
      title: `Issue ${number}`,
      url: `https://github.com/org/repo/issues/${number}`,
      assignees: [],
      labels: [{ name: label }],
      createdAt: `2024-${month}-01T00:00:00Z`,
      author: { login: "alice" },
      milestone: null,
      body,
    });
    const issues = [
      issue(42, "work-on", "01", held(line("Quality"))),
      issue(43, "work-on", "02", "Depends on #42"),
      issue(44, tier, "03", "Unrelated coding work"),
    ];
    const pick = async (required: string[]) => {
      const dir = await Deno.makeTempDir({ prefix: "required-check-hold-" });
      try {
        const checks = checksGh("", () => required);
        const calls: string[][] = [];
        const gh = (args: string[]): Promise<string> => {
          calls.push(args);
          const [command, verb] = args;
          if (command === "issue" && verb === "list") {
            return Promise.resolve(JSON.stringify(issues));
          }
          if (command === "issue" && verb === "view") {
            const found = issues.find((i) => i.number === Number(args[2]));
            return Promise.resolve(
              JSON.stringify({ ...found, state: "OPEN" }),
            );
          }
          if (args.join(" ").includes("timeline")) {
            return Promise.resolve(JSON.stringify(
              ["work-on", "low-priority"].map((name) => ({
                event: "labeled",
                label: { name },
                actor: { login: "alice" },
              })),
            ));
          }
          if (/^repos\/org\/repo($|\/(rules\/)?branches\/)/.test(verb ?? "")) {
            return checks.gh(args);
          }
          return Promise.resolve("[]");
        };
        const messages: string[] = [];
        const result = await findOldestIssue({
          ...buildDefaultWorkerConfig(),
          workDir: dir,
          repos: ["org/repo"],
          allowedAuthors: ["alice"],
          shuffleRepos: false,
        }, {
          githubUser: "bot",
          ghCommandFn: gh,
          cache: new IssueCache(dir, 600),
          diagnostics: createDiagnostics({
            enabled: true,
            write: (m) => messages.push(m),
          }),
          selectionOptions: { randomFn: () => 0, randomPoolSize: 1 },
        });
        const writes = calls.filter((c) =>
          (c[0] === "issue" &&
            ["edit", "comment", "close", "create"].includes(c[1]!)) ||
          c.includes("-X") || c.includes("--method")
        );
        const selected = messages.filter((m) =>
          m.startsWith("[issue-finder] selected ")
        );
        return { output: result.output, selected, writes };
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    };
    const chosen = (number: number, source: string) => ({
      output:
        `org/repo|${number}|https://github.com/org/repo/issues/${number}||Issue ${number}`,
      selected: [
        `[issue-finder] selected repo=org/repo issue=#${number} source=${source}`,
      ],
    });

    const { writes, ...whileHeld } = await pick(["other"]);
    assertEquals(whileHeld, chosen(44, tier));
    // Issue #2535: the one expected write names #43's dependency in a comment.
    assertEquals(
      writes.map((c) => c.find((a) => a.startsWith("repos/"))),
      ["repos/org/repo/issues/43/comments"],
    );

    // Positive control: only the hold kept #42 from being selected.
    const { writes: _, ...released } = await pick(["Quality"]);
    assertEquals(released, chosen(42, "work-on"));
  });
}

Deno.test("readRequiredCheckNames - distinct names, and a bad slug refused (Issue #6334)", async () => {
  const { gh } = checksGh("", () => ["a", "a", "b"]);
  assertEquals(await readRequiredCheckNames("org/repo", gh), ["a", "b"]);
  const bad = checksGh("", () => []);
  await assertRejects(
    () => readRequiredCheckNames("org/repo/x", bad.gh),
    Error,
    "Invalid repository for required-check read",
  );
  assertEquals(bad.calls, []);
});

Deno.test("check-name grammar - accepted and refused names (Issue #6334)", () => {
  assert(isRequiredCheckName("CI / build (ubuntu, 1.2):+x"));
  for (const bad of ["", " a", "a ", "a`b", "a<b", "a\nb", "x".repeat(101)]) {
    assert(!isRequiredCheckName(bad), JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------------------
// The no-change run marker
// ---------------------------------------------------------------------------

const marker = (check: string) =>
  `<!-- vibe-awaiting-required-check check="${check}" reason="the ruleset write was refused" -->`;
const PROSE = "A".repeat(150) + " Here is my analysis.\n\n";

async function runPhase(
  output: string,
  options: {
    required?: string[];
    rejectEdit?: boolean;
    committed?: boolean;
    unreadable?: boolean;
  } = {},
) {
  const edits: string[] = [];
  const comments: string[] = [];
  let released = 0;
  const client: GitHubClient = {
    getIssue: () =>
      Promise.resolve({
        number: 42,
        title: "t",
        body: ORIGINAL,
        labels: ["work-on"],
        author: "human",
        assignees: ["testbot"],
        createdAt: "",
        updatedAt: "",
      }),
    getIssueComments: () => Promise.resolve([]),
    addLabel: () => Promise.resolve(),
    removeLabel: () => Promise.resolve(),
    postComment: (_r, _i, body) => {
      comments.push(body);
      return Promise.resolve(undefined);
    },
    editIssue: (_r, _i, updates) => {
      if (options.rejectEdit) return Promise.reject(new Error("HTTP 502"));
      edits.push(updates.body ?? "");
      return Promise.resolve();
    },
    assignIssue: () => Promise.resolve(),
    unassignIssue: () => {
      released++;
      return Promise.resolve();
    },
    closeIssue: () => Promise.resolve(),
  };
  const deps = createMockDeps();
  deps.github.createClient = () => client;
  deps.github.runGhCommand = options.unreadable
    ? () => Promise.reject(new Error("HTTP 502"))
    : checksGh("", () => options.required ?? []).gh;
  const ctx: IssueContext = {
    repo: "org/repo",
    issueNumber: 42,
    issueTitle: "t",
    issueBody: ORIGINAL,
    issueLabels: ["work-on"],
    issueComments: "",
    githubUser: "testbot",
    config: buildDefaultWorkerConfig(),
  };
  const state: PhaseState = {
    branchName: "issue-42-work",
    baseBranch: "main",
    defaultBranch: "main",
    repoPath: "/tmp/test-repo",
    clarityStatus: "not_assessed",
    claudeOutput: PROSE + output,
    executeStartTime: 0,
    baselineQualityPassed: true,
    baselineQualityOutput: "",
  };
  const result = options.committed
    ? await workOnIssueDeclaredHandoff(ctx, state, deps)
    : await workOnIssueHandleNoChanges(ctx, state, deps);
  const honoured = "reason" in result &&
    String(result.reason).startsWith("deferred: awaiting required check");
  return { result, honoured, edits, comments, released };
}

Deno.test("no-change marker - a valid one holds, comments and releases (Issue #6334)", async () => {
  const run = await runPhase(marker("Quality"));
  assert(run.honoured);
  assertEquals(run.result.status, "early_exit");
  assertEquals(run.edits, [
    held("Awaiting external action from #42 (required check `Quality`)"),
  ]);
  assertEquals(run.comments.length, 1);
  assertStringIncludes(run.comments[0]!, "repository administrator");
  assertEquals(run.released, 1);
});

for (
  const [label, output, options] of [
    ["already required", marker("Quality"), {
      required: ["Quality"] as string[],
    }],
    ["quoted in code", "```\n" + marker("Quality") + "\n```", {}],
    ["an invalid name", marker("<Quality>"), {}],
    ["a failed body edit", marker("Quality"), { rejectEdit: true }],
  ] as const
) {
  Deno.test(`no-change marker - ${label} is not held (Issue #6334)`, async () => {
    const run = await runPhase(output, options);
    assert(!run.honoured);
    assertEquals(run.edits.filter((e) => e.includes("Awaiting external")), []);
    assert(!run.comments.some((c) => c.includes("Awaiting a required check")));
  });
}

Deno.test("committed run - the marker is ignored (Issue #6334)", async () => {
  const run = await runPhase(marker("Quality"), { committed: true });
  assertEquals(run.result.status, "continue");
  assertEquals([run.edits, run.comments], [[], []]);
});

Deno.test("unreadable required checks - the marker is not honoured (Issue #6334)", async () => {
  const run = await runPhase(marker("Quality"), { unreadable: true });
  assert(!run.honoured);
  assertEquals(run.edits.filter((e) => e.includes("Awaiting external")), []);
});

// ---------------------------------------------------------------------------
// Hostile marker input
// ---------------------------------------------------------------------------

/** Built at run time, so no token-shaped literal sits in the source. */
const TOKEN = "ghp_" + "a1B2c3D4e5".repeat(4);
const OPEN = "<!-- vibe-awaiting-required-check";

Deno.test("detectRequiredCheckWait - unclosed openers are no marker (ReDoS guard)", () => {
  const openers = `${OPEN} `.repeat(5_000);
  assertEquals(detectRequiredCheckWait(openers), undefined);
  assertEquals(detectRequiredCheckWait(`--> ${openers}`), undefined);
  assertEquals(detectRequiredCheckWait(`${openers}\n\`-->\``), undefined);
});

Deno.test("detectRequiredCheckWait - long attribute runs (ReDoS guard)", () => {
  const detect = (attributes: string) =>
    detectRequiredCheckWait(`${OPEN} ${attributes} -->`);
  for (
    const attributes of [
      "check ".repeat(5_000),
      `check${" ".repeat(5_000)}`,
      `check="${"a".repeat(5_000)}`,
    ]
  ) {
    assertEquals(detect(attributes), {
      kind: "invalid",
      why: "missing 'check'",
    });
  }
  assertEquals(detect(`check="${"a".repeat(5_000)}"`)?.kind, "invalid");
  for (
    const reason of [
      "reason ".repeat(5_000),
      `reason="${"a ".repeat(5_000)}`,
    ]
  ) {
    assertEquals(detect(`check="a" ${reason}`), {
      kind: "invalid",
      why: "missing 'reason'",
    });
  }
  const long = detect(`check="a" reason="${"b ".repeat(5_000)}"`);
  assert(long?.kind === "valid");
  assertEquals(long.request.reason.length, 500);
});

Deno.test("detectRequiredCheckWait - a token cut at the reason limit is redacted first", () => {
  assert(redactSecrets(TOKEN) !== TOKEN, "the fixture is token-shaped");
  const found = detectRequiredCheckWait(
    `${OPEN} check="a" reason="${"x".repeat(485)} ${TOKEN}" -->`,
  );
  assert(found?.kind === "valid");
  assert(!found.request.reason.includes("ghp_"), found.request.reason);
});

Deno.test("detectRequiredCheckWait - a token-shaped check name is refused", () => {
  assert(isRequiredCheckName(TOKEN), "only redaction refuses it");
  assertEquals(
    detectRequiredCheckWait(`${OPEN} check="${TOKEN}" reason="why" -->`),
    { kind: "invalid", why: "'check' looks like a secret" },
  );
});

Deno.test("holdForRequiredCheck - the comment redacts its own inputs", async () => {
  const comments: string[] = [];
  const client = {
    getIssue: () => Promise.resolve({ body: ORIGINAL }),
    editIssue: () => Promise.resolve(),
    postComment: (_r: string, _i: number, body: string) => {
      comments.push(body);
      return Promise.resolve(undefined);
    },
  } as unknown as GitHubClient;
  await holdForRequiredCheck({
    ghClient: client,
    repo: "org/repo",
    issueNumber: 42,
    githubUser: "testbot",
    request: { check: TOKEN, reason: `${"x".repeat(485)} ${TOKEN}` },
    logger: makeLogger(),
    deps: { releaseClaim: () => Promise.resolve() as never },
  });
  assertEquals(comments.length, 1);
  assert(!comments[0]!.includes("ghp_"), comments[0]);
});

Deno.test("holdForRequiredCheck - an empty body is never rewritten (Issue #6334)", async () => {
  for (const body of ["", " \n\t "]) {
    const calls: string[] = [];
    const errors: unknown[] = [];
    const client = {
      getIssue: () => Promise.resolve({ body }),
      editIssue: () => Promise.resolve(void calls.push("edit")),
      postComment: () => Promise.resolve(void calls.push("comment")),
    } as unknown as GitHubClient;
    const held = await holdForRequiredCheck({
      ghClient: client,
      repo: "org/repo",
      issueNumber: 42,
      githubUser: "testbot",
      request: { check: "Quality", reason: "why" },
      logger: {
        ...makeLogger(),
        error: (_message: string, context?: unknown) => {
          errors.push((context as { error?: unknown })?.error);
        },
      },
      deps: {
        releaseClaim: () =>
          Promise.resolve(void calls.push("release")) as never,
      },
    });
    assertEquals(held, undefined);
    assertEquals(calls, []);
    assertEquals(errors, [
      "the issue body came back empty, so it was not rewritten",
    ]);
  }
});
