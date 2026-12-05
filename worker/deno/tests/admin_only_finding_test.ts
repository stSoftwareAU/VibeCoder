/**
 * Tests for admin_only_finding.ts — recognising a repository-admin finding the
 * worker cannot resolve (Issue #53).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  adminRepairBlockerComment,
  type AdminRepairDeps,
  isAdminOnlyRepoSettingsIssue,
  isRepoRefusal,
  NoAutomaticFixError,
  parseAdminRepairBlocker,
  parseRepoSettingsFindingId,
  type RecordedAdminRepairBlocker,
  repairAdminOnlyFinding,
  RepoAdminBlockedError,
  RepoAdminRefusalError,
} from "../lib/admin_only_finding.ts";
import {
  hardenRepo,
  type HardenRepoOutcome,
  type HardenResult,
  type HardenStep,
} from "../lib/repo_settings_harden.ts";
import { REPO_ADMIN_ACTION } from "../lib/repo_settings_scanner.ts";
import type { Result } from "../types.ts";
import { assertLinearGrowth } from "./support/growth.ts";

Deno.test("isAdminOnlyRepoSettingsIssue - a BP-REPO finding-id marker matches", () => {
  for (
    const id of [
      "BP-REPO-RULESET-NO-REVIEW",
      "BP-REPO-CODEOWNERS-NOT-ENFORCED",
      "BP-REPO-SECRET-SCANNING-OFF",
      "BP-REPO-DEFAULT-TOKEN-WRITE",
    ]
  ) {
    assertEquals(
      isAdminOnlyRepoSettingsIssue(`<!-- finding-id: ${id} -->\n\nbody`),
      true,
      id,
    );
  }
});

Deno.test("isAdminOnlyRepoSettingsIssue - the admin-action prose matches even without the marker", () => {
  assertEquals(
    isAdminOnlyRepoSettingsIssue(
      "## Suggested fix\n\nRepository admin action — the worker cannot change " +
        "repository settings. Settings → Rules → require a review.",
    ),
    true,
  );
});

Deno.test("isAdminOnlyRepoSettingsIssue - a non-repo finding does NOT match", () => {
  for (
    const body of [
      "<!-- finding-id: BP-LINTER-github-actions -->\n\nadd actionlint",
      "<!-- finding-id: BP-SUPPLY-CHAIN-STALE -->\n\nbump deps",
      "Fix the null pointer in main.ts",
      "",
    ]
  ) {
    assertEquals(isAdminOnlyRepoSettingsIssue(body), false, body);
  }
});

Deno.test("isAdminOnlyRepoSettingsIssue - matching is case-insensitive and whitespace-tolerant", () => {
  assertEquals(
    isAdminOnlyRepoSettingsIssue(
      "<!--   finding-id:   bp-repo-secret-scanning-off   -->",
    ),
    true,
  );
});

Deno.test("isAdminOnlyRepoSettingsIssue - the marker only inside an inline code span is NOT admin-only (Issue #3295)", () => {
  for (
    const body of [
      "The scanner files `<!-- finding-id: BP-REPO-DEFAULT-TOKEN-WRITE -->` on each finding.",
      "Double-backtick span: `` <!-- finding-id: BP-REPO-SECRET-SCANNING-OFF --> `` here.",
    ]
  ) {
    assertEquals(isAdminOnlyRepoSettingsIssue(body), false, body);
  }
});

Deno.test("isAdminOnlyRepoSettingsIssue - the marker only inside a fenced code block or blockquote is NOT admin-only (Issue #3295)", () => {
  for (
    const body of [
      "Example body:\n\n```markdown\n<!-- finding-id: BP-REPO-RULESET-NO-REVIEW -->\n```\n\nEnd.",
      "~~~\n<!-- finding-id: BP-REPO-RULESET-NO-REVIEW -->\n~~~",
      "> <!-- finding-id: BP-REPO-RULESET-NO-REVIEW -->\n\nQuoted above.",
    ]
  ) {
    assertEquals(isAdminOnlyRepoSettingsIssue(body), false, body);
  }
});

Deno.test("isAdminOnlyRepoSettingsIssue - the admin-action prose only inside backticks, a code fence or a blockquote is NOT admin-only (Issue #3295)", () => {
  for (
    const body of [
      "The scanner writes `Repository admin action — the worker cannot change repository settings.` as its fix.",
      "Fix text:\n\n```\nRepository admin action — the worker cannot change repository settings.\n```\n",
      "> Repository admin action — the worker cannot change repository settings.\n\nThat line is wrong.",
    ]
  ) {
    assertEquals(isAdminOnlyRepoSettingsIssue(body), false, body);
  }
});

Deno.test("isAdminOnlyRepoSettingsIssue - a scanner-format body is still admin-only with only the marker or only the prose (Issue #3295)", () => {
  const markerOnly =
    "<!-- finding-id: BP-REPO-DEFAULT-TOKEN-WRITE -->\n\n## Finding\n\n" +
    "The default `GITHUB_TOKEN` is read-write.\n\n```text\npermissions: write-all\n```\n\n" +
    "## Suggested fix\n\nSet the default token to read-only.";
  const proseOnly =
    "## Finding\n\nThe default `GITHUB_TOKEN` is read-write.\n\n" +
    "```text\npermissions: write-all\n```\n\n## Suggested fix\n\n" +
    "Repository admin action — the worker cannot change repository settings. " +
    "Settings → Actions → read-only.";
  const markerOnlyCrlf = markerOnly.replace(/\n/g, "\r\n");

  for (const body of [markerOnly, proseOnly, markerOnlyCrlf]) {
    assertEquals(isAdminOnlyRepoSettingsIssue(body), true, body);
  }
});

Deno.test("isAdminOnlyRepoSettingsIssue - hostile backtick and fence runs scale linearly (Issue #3295)", () => {
  for (
    const build of [
      // Fence-opener hostile case: a long backtick run at the start of a line
      // never reaches the inline-code-span regex at all — it is swallowed by
      // the fence-opener branch instead, so this alone does not exercise the
      // `(?<!`)` lookbehind that keeps that regex linear.
      (chars: number) => "`".repeat(chars) + "x",
      (chars: number) => "` ".repeat(chars / 2) + "``x",
      (chars: number) => "```\n" + "x\n".repeat(chars / 2),
      // Code-span hostile case: a long backtick run NOT at the start of a
      // line falls through to the inline-code-span regex, which is the one
      // the `(?<!`)` lookbehind keeps linear.
      (chars: number) => "x" + "`".repeat(chars) + "x",
    ]
  ) {
    const result = assertLinearGrowth(
      "isAdminOnlyRepoSettingsIssue, hostile backtick/fence runs",
      build,
      isAdminOnlyRepoSettingsIssue,
      { baseChars: 10_000 },
    );
    assertEquals(result, false);
  }
});

Deno.test("isAdminOnlyRepoSettingsIssue - the fragment without the scanner's lead-in is NOT admin-only (Issue #3360)", () => {
  for (
    const body of [
      "The scanner's fix says the worker cannot change repository settings, so it hands off.",
      '- [ ] A body quoting "the worker cannot change repository settings" is not admin-only.',
      "- [ ] A body quoting \u201cthe worker cannot change repository settings\u201d is not admin-only.",
      'Repository admin action and "the worker cannot change repository settings" are both quoted here.',
    ]
  ) {
    assertEquals(isAdminOnlyRepoSettingsIssue(body), false, body);
  }
});

Deno.test("isAdminOnlyRepoSettingsIssue - the scanner's full sentence is admin-only, marker or not, even line-wrapped (Issue #3360)", () => {
  for (
    const body of [
      "<!-- finding-id: BP-REPO-DEFAULT-TOKEN-WRITE -->\n\n## Suggested fix\n\n" +
      "Repository admin action \u2014 the worker cannot change repository settings. " +
      "Settings \u2192 Actions \u2192 General \u2192 Workflow permissions.",
      "## Suggested fix\n\nRepository admin action \u2014 the worker cannot change repository settings.",
      "Repository admin action \u2014 the worker cannot change\nrepository settings.",
    ]
  ) {
    assertEquals(isAdminOnlyRepoSettingsIssue(body), true, body);
  }
});

Deno.test("isAdminOnlyRepoSettingsIssue - matches the scanner's REPO_ADMIN_ACTION constant (Issue #3360)", () => {
  assertEquals(isAdminOnlyRepoSettingsIssue(REPO_ADMIN_ACTION), true);
  assertEquals(
    isAdminOnlyRepoSettingsIssue(
      "## Suggested fix\n\n" + REPO_ADMIN_ACTION +
        " Settings \u2192 Code security.",
    ),
    true,
  );
});

Deno.test("isAdminOnlyRepoSettingsIssue - hostile whitespace and partial-sentence runs scale linearly (Issue #3360)", () => {
  for (
    const build of [
      (chars: number) =>
        "Repository admin action \u2014" + " ".repeat(chars) + "x",
      (chars: number) =>
        "Repository admin action \u2014 the worker cannot change repository"
          .repeat(Math.max(1, Math.floor(chars / 64))),
    ]
  ) {
    const result = assertLinearGrowth(
      "isAdminOnlyRepoSettingsIssue, hostile admin-action runs",
      build,
      isAdminOnlyRepoSettingsIssue,
      { baseChars: 10_000 },
    );
    assertEquals(result, false);
  }
});

// ---------------------------------------------------------------------------
// parseRepoSettingsFindingId — the one source of truth for the marker, shared
// with setup's audit-issue close-out (Issue #2629).
// ---------------------------------------------------------------------------

Deno.test("parseRepoSettingsFindingId - a valid marker yields its finding id", () => {
  assertEquals(
    parseRepoSettingsFindingId(
      "<!-- finding-id: BP-REPO-DEFAULT-TOKEN-WRITE -->\n\n## Finding",
    ),
    "BP-REPO-DEFAULT-TOKEN-WRITE",
  );
});

Deno.test("parseRepoSettingsFindingId - whitespace variants and case are normalised", () => {
  for (
    const body of [
      "<!--finding-id:BP-REPO-SECRET-SCANNING-OFF-->",
      "<!--   finding-id:   BP-REPO-SECRET-SCANNING-OFF   -->",
      "<!--\tfinding-id:\tbp-repo-secret-scanning-off\n-->",
      "intro text\n<!-- finding-id: BP-REPO-SECRET-SCANNING-OFF -->\nmore",
    ]
  ) {
    assertEquals(
      parseRepoSettingsFindingId(body),
      "BP-REPO-SECRET-SCANNING-OFF",
      body,
    );
  }
});

Deno.test("parseRepoSettingsFindingId - a non-BP-REPO id yields null", () => {
  for (
    const body of [
      "<!-- finding-id: BP-WORKER-TOKEN-CAN-EDIT-RULESETS -->",
      "<!-- finding-id: BP-LINTER-github-actions -->",
      "<!-- finding-id: SEC-0123abcd -->",
    ]
  ) {
    assertEquals(parseRepoSettingsFindingId(body), null, body);
  }
});

Deno.test("parseRepoSettingsFindingId - a body with no marker yields null", () => {
  for (
    const body of [
      "",
      "Repository admin action — the worker cannot change repository settings.",
      "finding-id: BP-REPO-DEFAULT-TOKEN-WRITE (not inside an HTML comment)",
    ]
  ) {
    assertEquals(parseRepoSettingsFindingId(body), null, body);
  }
});

Deno.test("parseRepoSettingsFindingId - a marker only quoted in code yields null, so setup's close-out ignores it (Issue #3295)", () => {
  for (
    const body of [
      "`<!-- finding-id: BP-REPO-DEFAULT-TOKEN-WRITE -->`",
      "```\n<!-- finding-id: BP-REPO-DEFAULT-TOKEN-WRITE -->\n```",
    ]
  ) {
    assertEquals(parseRepoSettingsFindingId(body), null, body);
  }
});

// Issue #3266 — a security-policy finding is fixed by an ordinary PR.
Deno.test("isAdminOnlyRepoSettingsIssue - BP-REPO-SECURITY-POLICY-MISSING is worker-fixable on its marker alone (Issue #3266)", () => {
  for (
    const marker of [
      "<!-- finding-id: BP-REPO-SECURITY-POLICY-MISSING -->",
      "<!--   finding-id:   bp-repo-security-policy-missing   -->",
    ]
  ) {
    assertEquals(
      isAdminOnlyRepoSettingsIssue(`${marker}\n\nAdd a SECURITY.md`),
      false,
      marker,
    );
  }
  assertEquals(
    parseRepoSettingsFindingId(
      "<!-- finding-id: BP-REPO-SECURITY-POLICY-MISSING -->",
    ),
    "BP-REPO-SECURITY-POLICY-MISSING",
  );
});

Deno.test("isAdminOnlyRepoSettingsIssue - the admin-action prose still wins over a worker-fixable marker (Issue #3266)", () => {
  assertEquals(
    isAdminOnlyRepoSettingsIssue(
      "<!-- finding-id: BP-REPO-SECURITY-POLICY-MISSING -->\n\n" +
        "Repository admin action — the worker cannot change repository settings.",
    ),
    true,
  );
});

Deno.test("isAdminOnlyRepoSettingsIssue - other BP-REPO ids stay admin-only beside the allowlist (Issue #3266)", () => {
  for (
    const id of ["BP-REPO-PVR-OFF", "BP-REPO-CODEOWNERS-REVIEW-OFF"]
  ) {
    assertEquals(
      isAdminOnlyRepoSettingsIssue(`<!-- finding-id: ${id} -->`),
      true,
      id,
    );
  }
});

// ---------------------------------------------------------------------------
// repairAdminOnlyFinding — the worker applies the setting itself (Issue #4298)
// ---------------------------------------------------------------------------

const ADMIN_PERMISSIONS = {
  admin: true,
  maintain: true,
  push: true,
  pull: true,
};

function outcomeOf(results: HardenResult[]): HardenRepoOutcome {
  return {
    results,
    coordinates: [],
    referenceCount: 0,
    templateReferenceCount: 0,
    unreadable: [],
  };
}

/**
 * Deps whose hardener answers by `apply` (false: the read-only plan and the
 * verification, in order; true: the write) and whose GitHub reads answer by
 * endpoint. `results` alone answers every call the same way.
 */
function makeDeps(opts: {
  results?: HardenResult[];
  plans?: HardenResult[][];
  apply?: HardenResult[];
  permissions?: Record<string, boolean> | null;
  reads?: Record<string, Result<unknown>>;
  knownBlockers?: RecordedAdminRepairBlocker[];
  seen?: Array<readonly string[]>;
  calls?: { apply: number; plan: number };
}): AdminRepairDeps {
  const calls = opts.calls ?? { apply: 0, plan: 0 };
  return {
    harden: (_repo, kinds, apply) => {
      opts.seen?.push(kinds);
      if (apply) {
        calls.apply++;
        return Promise.resolve(outcomeOf(opts.apply ?? opts.results ?? []));
      }
      const plans = opts.plans;
      const results = plans
        ? plans[Math.min(calls.plan, plans.length - 1)]!
        : opts.results ?? [];
      calls.plan++;
      return Promise.resolve(outcomeOf(results));
    },
    readGitHub: (endpoint) => {
      if (endpoint === "repos/org/repo" || endpoint === "repos/o/r") {
        return Promise.resolve({
          ok: true,
          value: opts.permissions === null
            ? {}
            : { permissions: opts.permissions ?? ADMIN_PERMISSIONS },
        });
      }
      return Promise.resolve(
        opts.reads?.[endpoint] ??
          { ok: false, error: new Error(`unexpected read ${endpoint}`) },
      );
    },
    knownBlockers: opts.knownBlockers ?? [],
  };
}

/** Plan and write refused alike: the pre-existing refusal cases. */
function hardenStub(
  results: HardenResult[],
  seen: Array<readonly string[]>,
): AdminRepairDeps {
  return makeDeps({ results, seen });
}

function step(kind: HardenStep["kind"]): HardenStep {
  return { kind, title: `Fix ${kind}`, method: "PUT", endpoint: "x" };
}

Deno.test("repairAdminOnlyFinding - applies only the finding's own setting (Issue #4298)", async () => {
  const seen: Array<readonly string[]> = [];
  const result = await repairAdminOnlyFinding(
    "org/repo",
    "<!-- finding-id: BP-REPO-DEFAULT-TOKEN-WRITE -->\n\nbody",
    makeDeps({
      plans: [[{ step: step("workflow-token"), status: "planned" }], []],
      apply: [{ step: step("workflow-token"), status: "applied" }],
      seen,
    }),
  );
  assertEquals(seen[0], ["workflow-token"]);
  assert(seen.every((k) => k.length === 1 && k[0] === "workflow-token"));
  assertEquals(result.ok, true);
  if (result.ok) assertStringIncludes(result.value, "Fix workflow-token");
});

Deno.test("repairAdminOnlyFinding - a setting that already holds is a success (Issue #4298)", async () => {
  const result = await repairAdminOnlyFinding(
    "org/repo",
    "<!-- finding-id: BP-REPO-RULESET-NO-REVIEW -->",
    hardenStub([], []),
  );
  assertEquals(result.ok, true);
});

Deno.test("repairAdminOnlyFinding - a refused write is a failure to retry, never a hand-off (Issue #4298)", async () => {
  const result = await repairAdminOnlyFinding(
    "org/repo",
    "<!-- finding-id: BP-REPO-SECRET-SCANNING-OFF -->",
    hardenStub([{
      step: step("secret-scanning"),
      status: "failed",
      detail: "HTTP 403: Must have admin rights",
    }], []),
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    assertStringIncludes(result.error.message, "Must have admin rights");
    // A refused write is a repo/token refusal, not a worker defect (Issue #4442).
    assertEquals(result.error instanceof NoAutomaticFixError, false);
    assert(result.error instanceof RepoAdminRefusalError);
  }
});

Deno.test("repairAdminOnlyFinding - a finding with no automatic fix fails rather than guessing (Issue #4298)", async () => {
  const seen: Array<readonly string[]> = [];
  const result = await repairAdminOnlyFinding(
    "org/repo",
    "## Suggested fix\n\n" + REPO_ADMIN_ACTION + " Do something unusual.",
    hardenStub([], seen),
  );
  assertEquals(result.ok, false);
  if (!result.ok) {
    // An unmapped finding is a worker defect (Issue #4442).
    assert(result.error instanceof NoAutomaticFixError);
  }
  assertEquals(seen, [], "nothing is written for an unmapped finding");
});

/** Fail the finding's repair with `results`; return the error it produced. */
async function repairError(results: HardenResult[]): Promise<Error> {
  const result = await repairAdminOnlyFinding(
    "org/repo",
    "<!-- finding-id: BP-REPO-RULESET-NO-REVIEW -->",
    hardenStub(results, []),
  );
  if (result.ok) throw new Error("expected the repair to fail");
  return result.error;
}

Deno.test("repairAdminOnlyFinding #4442 - a hardener exception reported as a failed result is not a repository refusal", async () => {
  // The exact shape hardenRepo's catch-all records for an exception thrown
  // in its own planning code: it never throws, so this is the crash path.
  const error = await repairError([{
    step: {
      kind: "ruleset-reviews",
      title: "Read repos/org/repo",
      method: "PUT",
      endpoint: "repos/org/repo",
    },
    status: "failed",
    detail: "TypeError: Cannot read properties of undefined (reading 'map')",
  }]);
  assertEquals(error instanceof RepoAdminRefusalError, false);
  assertStringIncludes(error.message, "TypeError");
});

Deno.test("repairAdminOnlyFinding #4442 - a 422, a 5xx or a local write fault is not a repository refusal", async () => {
  for (
    const detail of [
      "gh: Invalid request. (HTTP 422)",
      "gh: Server Error (HTTP 502)",
      "Permission denied (os error 13): writing the request body temp file",
    ]
  ) {
    const error = await repairError([{
      step: step("ruleset-reviews"),
      status: "failed",
      detail,
    }]);
    assertEquals(error instanceof RepoAdminRefusalError, false, detail);
  }
});

Deno.test("repairAdminOnlyFinding #4442 - a 403, a 404, an organisation ruleset, an inherited role and a held skip are refusals", async () => {
  const cases: HardenResult[] = [
    {
      step: step("ruleset-reviews"),
      status: "failed",
      detail: "gh: Must have admin rights to Repository. (HTTP 403)",
    },
    { step: step("ruleset-reviews"), status: "failed", detail: "HTTP 404" },
    {
      step: step("ruleset-reviews"),
      status: "failed",
      refusal: "organisation-ruleset",
      detail: "ruleset 7 on main is not this repository's to edit",
    },
    {
      step: step("ruleset-reviews"),
      status: "failed",
      refusal: "inherited-role",
      detail: "bot is still admin after the write",
    },
    {
      // A skip counts only for the finding's own step (default-branch-approval).
      step: step("default-branch-approval"),
      status: "skipped",
      detail: "held by the plan",
    },
  ];
  for (const result of cases) {
    assert(isRepoRefusal(result), result.detail);
    assert(
      (await repairError([result])) instanceof RepoAdminRefusalError,
      result.detail,
    );
  }
});

Deno.test("repairAdminOnlyFinding #4442 - one worker fault among refusals keeps the whole failure a worker defect", async () => {
  const error = await repairError([
    {
      step: step("ruleset-reviews"),
      status: "failed",
      detail: "gh: Must have admin rights to Repository. (HTTP 403)",
    },
    {
      step: step("secret-scanning"),
      status: "failed",
      detail: "gh: Invalid request. (HTTP 422)",
    },
  ]);
  assertEquals(error instanceof RepoAdminRefusalError, false);
});

Deno.test("repairAdminOnlyFinding #4442 - through the real hardenRepo, a 403 is a refusal and a local exception is not", async () => {
  const dir = await Deno.makeTempDir({ prefix: "admin-only-4442-" });
  try {
    const repair = (repo: string, fault: Error) =>
      repairAdminOnlyFinding(
        repo,
        "<!-- finding-id: BP-REPO-RULESET-NO-REVIEW -->",
        {
          harden: (target, kinds, apply) =>
            hardenRepo(target, {
              apply,
              ghCommandFn: () => Promise.reject(fault),
              onlyKinds: kinds,
              defaultBranchCachePath: `${dir}/default-branch.json`,
            }),
          readGitHub: () =>
            Promise.resolve({ ok: false as const, error: fault }),
          knownBlockers: [],
        },
      );
    const refused = await repair(
      "org/refused-4442",
      new Error("gh: Must have admin rights to Repository. (HTTP 403)"),
    );
    assert(!refused.ok && refused.error instanceof RepoAdminRefusalError);
    const crashed = await repair(
      "org/crashed-4442",
      new TypeError("Cannot read properties of undefined (reading 'trim')"),
    );
    assert(!crashed.ok);
    if (!crashed.ok) {
      assertEquals(crashed.error instanceof RepoAdminRefusalError, false);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Issue #5727 — read-only checks, a precise blocker, no repeated identical write
// ---------------------------------------------------------------------------

const RULESET_BODY = "<!-- finding-id: BP-REPO-RULESET-NO-REVIEW -->";
const SECRET_BODY = "<!-- finding-id: BP-REPO-SECRET-SCANNING-OFF -->";
const errRead = (message = "gh: Not Found (HTTP 404)"): Result<unknown> => ({
  ok: false,
  error: new Error(message),
});

function rulesetStep(
  method: HardenStep["method"],
  endpoint: string,
  body = "{}",
): HardenStep {
  return {
    kind: "default-branch-approval",
    title: "Require an approving review",
    method,
    endpoint,
    body,
  };
}

const planned = (s: HardenStep): HardenResult => ({
  step: s,
  status: "planned",
});
const refusedWrite = (s: HardenStep, detail: string): HardenResult => ({
  step: s,
  status: "failed",
  detail,
});

async function blocked(
  opts: Parameters<typeof makeDeps>[0],
  body = RULESET_BODY,
): Promise<RepoAdminBlockedError> {
  const result = await repairAdminOnlyFinding("o/r", body, makeDeps(opts));
  if (result.ok) throw new Error("expected a blocker");
  assert(result.error instanceof RepoAdminBlockedError, result.error.message);
  return result.error;
}

Deno.test("repairAdminOnlyFinding #5727 - a setting that already holds is verified by a read-only plan and never written", async () => {
  const calls = { apply: 0, plan: 0 };
  const result = await repairAdminOnlyFinding(
    "o/r",
    RULESET_BODY,
    makeDeps({ results: [], calls }),
  );
  assert(result.ok);
  assertStringIncludes(result.value, "already holds");
  assertEquals(calls.apply, 0);
});

Deno.test("repairAdminOnlyFinding #5727 - a token below the needed role is blocked before any write", async () => {
  for (const permissions of [{ admin: false, maintain: false, push: true }]) {
    const calls = { apply: 0, plan: 0 };
    const error = await blocked({
      plans: [[planned(rulesetStep("PUT", "rulesets/7"))]],
      permissions,
      calls,
    });
    assertEquals(error.blocker.kind, "token-lacks-admin");
    assertEquals(error.unchanged, false);
    assertStringIncludes(error.blocker.detail, "write permission");
    assertStringIncludes(error.blocker.detail, "No write was sent");
    assertEquals(calls.apply, 0);
  }
  // A non-ruleset finding needs admin; maintain is not enough.
  const calls = { apply: 0, plan: 0 };
  const error = await blocked({
    plans: [[planned({ ...step("secret-scanning") })]],
    permissions: { admin: false, maintain: true, push: true },
    calls,
  }, SECRET_BODY);
  assertEquals(error.blocker.kind, "token-lacks-admin");
  assertEquals(calls.apply, 0);
});

Deno.test("repairAdminOnlyFinding #5727 - control: with admin the write proceeds", async () => {
  const s = rulesetStep("PUT", "rulesets/7");
  const calls = { apply: 0, plan: 0 };
  const result = await repairAdminOnlyFinding(
    "o/r",
    RULESET_BODY,
    makeDeps({
      plans: [[planned(s)], []],
      apply: [{ step: s, status: "applied" }],
      calls,
    }),
  );
  assert(result.ok);
  assertEquals(calls.apply, 1);
});

Deno.test("repairAdminOnlyFinding #5727 - an unreadable token permission fails loud with no write", async () => {
  const calls = { apply: 0, plan: 0 };
  const result = await repairAdminOnlyFinding(
    "o/r",
    RULESET_BODY,
    makeDeps({
      plans: [[planned(rulesetStep("PUT", "rulesets/7"))]],
      permissions: null,
      calls,
    }),
  );
  assert(!result.ok);
  assertEquals(result.error instanceof RepoAdminRefusalError, false);
  assertStringIncludes(result.error.message, "could not read the worker token");
  assertEquals(calls.apply, 0);
});

Deno.test("repairAdminOnlyFinding #5727 - a refused PUT of a ruleset that is gone is a stale-ruleset-id", async () => {
  const s = rulesetStep("PUT", "rulesets/7");
  const error = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "HTTP 404: Not Found")],
    reads: { "repos/o/r/rulesets/7": errRead() },
  });
  assertEquals(error.blocker.kind, "stale-ruleset-id");
  assertStringIncludes(error.blocker.detail, "diagnosed by GET");
  assertStringIncludes(error.blocker.detail, "repos/o/r/rulesets/7");
});

Deno.test("repairAdminOnlyFinding #5727 - a refused PUT of an organisation ruleset is ruleset-inherited", async () => {
  const s = rulesetStep("PUT", "rulesets/7");
  const error = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "HTTP 404: Not Found")],
    reads: {
      "repos/o/r/rulesets/7": {
        ok: true,
        value: { source_type: "Organization" },
      },
    },
  });
  assertEquals(error.blocker.kind, "ruleset-inherited");
  const flagged = await blocked({
    plans: [[planned(s)]],
    apply: [{ ...refusedWrite(s, "x"), refusal: "organisation-ruleset" }],
  });
  assertEquals(flagged.blocker.kind, "ruleset-inherited");
});

Deno.test("repairAdminOnlyFinding #5727 - a refused POST of a ruleset names an unsupported endpoint or a missing ruleset", async () => {
  const s = rulesetStep("POST", "rulesets");
  const unsupported = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "HTTP 404: Not Found")],
    reads: { "repos/o/r/rulesets": errRead() },
  });
  assertEquals(unsupported.blocker.kind, "rulesets-unsupported");
  const missing = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "HTTP 404: Not Found")],
    reads: { "repos/o/r/rulesets": { ok: true, value: [] } },
  });
  assertEquals(missing.blocker.kind, "ruleset-missing");
});

Deno.test("repairAdminOnlyFinding #5727 - any other refusal is write-refused", async () => {
  const s = rulesetStep("PUT", "rulesets/7");
  const error = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "gh: Forbidden (HTTP 403)")],
    reads: {
      "repos/o/r/rulesets/7": {
        ok: true,
        value: { source_type: "Repository" },
      },
    },
  });
  assertEquals(error.blocker.kind, "write-refused");
  assertEquals(error instanceof RepoAdminRefusalError, true);
});

Deno.test("repairAdminOnlyFinding #5727 - a recorded fingerprint sends no write; a changed plan does", async () => {
  const s = rulesetStep("PUT", "rulesets/7", '{"v":1}');
  const reads: Record<string, Result<unknown>> = {
    "repos/o/r/rulesets/7": errRead(),
  };
  const first = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "HTTP 404: Not Found")],
    reads,
  });
  const known = [{
    fingerprint: first.blocker.fingerprint,
    kind: first.blocker.kind,
  }];
  assertEquals(first.blocker.fingerprint.length, 64);

  const calls = { apply: 0, plan: 0 };
  const again = await blocked({
    plans: [[planned(s)]],
    knownBlockers: known,
    calls,
  });
  assertEquals(again.unchanged, true);
  assertEquals(again.blocker.kind, "stale-ruleset-id");
  assertEquals(calls.apply, 0);

  const changed = rulesetStep("PUT", "rulesets/7", '{"v":2}');
  const calls2 = { apply: 0, plan: 0 };
  const next = await blocked({
    plans: [[planned(changed)]],
    apply: [refusedWrite(changed, "HTTP 404: Not Found")],
    reads,
    knownBlockers: known,
    calls: calls2,
  });
  assertEquals(next.unchanged, false);
  assert(next.blocker.fingerprint !== first.blocker.fingerprint);
  assertEquals(calls2.apply, 1);
});

Deno.test("repairAdminOnlyFinding #5727 - a repair is verified by a fresh read-only plan", async () => {
  const s = rulesetStep("PUT", "rulesets/7");
  const applied: HardenResult[] = [{ step: s, status: "applied" }];
  const clean = await repairAdminOnlyFinding(
    "o/r",
    RULESET_BODY,
    makeDeps({ plans: [[planned(s)], []], apply: applied }),
  );
  assert(clean.ok);
  assertStringIncludes(clean.value, "Verified");

  const stale = await repairAdminOnlyFinding(
    "o/r",
    RULESET_BODY,
    makeDeps({ plans: [[planned(s)]], apply: applied }),
  );
  assert(!stale.ok);
  assertEquals(stale.error instanceof RepoAdminRefusalError, false);
  assertStringIncludes(stale.error.message, "fresh read-only plan still finds");
});

Deno.test("repairAdminOnlyFinding #5727 - a ruleset read failing with a non-NotFound error is write-refused", async () => {
  const s = rulesetStep("PUT", "rulesets/7");
  const error = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "HTTP 404: Not Found")],
    reads: { "repos/o/r/rulesets/7": errRead("HTTP 500: Server Error") },
  });
  assertEquals(error.blocker.kind, "write-refused");
  assertStringIncludes(error.blocker.detail, "HTTP 500");
});

Deno.test("repairAdminOnlyFinding #5727 - a refused rulesets list read is rulesets-unsupported", async () => {
  const s = rulesetStep("POST", "rulesets");
  const error = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "HTTP 404: Not Found")],
    reads: {
      "repos/o/r/rulesets": errRead("HTTP 403: Resource not accessible"),
    },
  });
  assertEquals(error.blocker.kind, "rulesets-unsupported");
});

Deno.test("repairAdminOnlyFinding #5727 - a refused write on a non-ruleset endpoint is write-refused", async () => {
  for (
    const [body, kind] of [
      [SECRET_BODY, "secret-scanning"],
      ["<!-- finding-id: BP-REPO-DEFAULT-TOKEN-WRITE -->", "workflow-token"],
    ] as const
  ) {
    const s = step(kind);
    const error = await blocked({
      plans: [[planned(s)]],
      apply: [refusedWrite(s, "HTTP 403: Resource not accessible")],
    }, body);
    assertEquals(error.blocker.kind, "write-refused", kind);
    assertStringIncludes(error.blocker.detail, "HTTP 403");
  }
});

Deno.test("repairAdminOnlyFinding #5727 - an apply failure that is not a refusal is a plain Error", async () => {
  const s = step("secret-scanning");
  const result = await repairAdminOnlyFinding(
    "o/r",
    SECRET_BODY,
    makeDeps({
      plans: [[planned(s)]],
      apply: [refusedWrite(s, "HTTP 422: Validation Failed")],
    }),
  );
  assert(!result.ok);
  assertEquals(result.error instanceof RepoAdminRefusalError, false);
  assertEquals(result.error instanceof RepoAdminBlockedError, false);
  assertStringIncludes(result.error.message, "HTTP 422");
});

Deno.test("repairAdminOnlyFinding #5727 - maintain suffices for a ruleset finding but not for another", async () => {
  const maintain = { admin: false, maintain: true, push: true };
  const s = rulesetStep("PUT", "rulesets/7");
  const calls = { apply: 0, plan: 0 };
  const result = await repairAdminOnlyFinding(
    "o/r",
    RULESET_BODY,
    makeDeps({
      plans: [[planned(s)], []],
      apply: [{ step: s, status: "applied" }],
      permissions: maintain,
      calls,
    }),
  );
  assert(result.ok);
  assertEquals(calls.apply, 1);

  const other = { calls: { apply: 0, plan: 0 } };
  const error = await blocked({
    plans: [[planned(step("workflow-token"))]],
    permissions: maintain,
    calls: other.calls,
  }, "<!-- finding-id: BP-REPO-DEFAULT-TOKEN-WRITE -->");
  assertEquals(error.blocker.kind, "token-lacks-admin");
  assertEquals(other.calls.apply, 0);
});

Deno.test("repairAdminOnlyFinding #5727 - a permissions payload mapping to no known role fails closed and says so", async () => {
  const error = await blocked({
    plans: [[planned(step("secret-scanning"))]],
    permissions: { admin: false, maintain: false, push: false, pull: true },
  }, SECRET_BODY);
  assertEquals(error.blocker.kind, "token-lacks-admin");
  assertStringIncludes(error.blocker.detail, "mapped to no known role");
});

const HEX = "a".repeat(64);

Deno.test("parseAdminRepairBlocker #5727 - round-trips the comment and rejects quoted or malformed markers", () => {
  const comment = adminRepairBlockerComment({
    kind: "stale-ruleset-id",
    findingId: "BP-REPO-RULESET-NO-REVIEW",
    detail: "gone",
    fingerprint: HEX,
  });
  assertEquals(
    comment.split("\n")[0],
    `<!-- vibe-admin-repair-blocker fingerprint="${HEX}" kind="stale-ruleset-id" -->`,
  );
  assertStringIncludes(comment, "## Repository-admin setting blocked");
  assertEquals(parseAdminRepairBlocker(comment), {
    fingerprint: HEX,
    kind: "stale-ruleset-id",
  });
  // The planning-stage kind round-trips too, so it can deduplicate.
  assertEquals(
    parseAdminRepairBlocker(adminRepairBlockerComment({
      kind: "read-refused",
      findingId: "BP-REPO-SECRET-SCANNING-OFF",
      detail: "refused",
      fingerprint: HEX,
    })),
    { fingerprint: HEX, kind: "read-refused" },
  );
  assertEquals(parseAdminRepairBlocker("note\n" + comment), null);
  assertEquals(parseAdminRepairBlocker(" " + comment), null);
  assertEquals(
    parseAdminRepairBlocker(
      `see \`<!-- vibe-admin-repair-blocker fingerprint="${HEX}" kind="write-refused" -->\``,
    ),
    null,
  );
  assertEquals(
    parseAdminRepairBlocker(
      `<!-- vibe-admin-repair-blocker fingerprint="${
        "A".repeat(64)
      }" kind="write-refused" -->`,
    ),
    null,
  );
  assertEquals(
    parseAdminRepairBlocker(
      `<!-- vibe-admin-repair-blocker fingerprint="${HEX}" kind="nonsense" -->`,
    ),
    null,
  );
  assertEquals(
    parseAdminRepairBlocker(
      '<!-- vibe-admin-repair-blocker fingerprint="' + "a".repeat(100000) + "!",
    ),
    null,
  );
});

Deno.test("repairAdminOnlyFinding #5727 - a refused read-only plan is a recorded blocker, skipped while unchanged", async () => {
  const held: HardenResult = {
    step: step("secret-scanning"),
    status: "skipped",
    detail: "gh: Must have admin rights to Repository. (HTTP 403)",
  };
  // A capable token whose plan read is refused: read-refused, no write.
  const calls = { apply: 0, plan: 0 };
  const first = await blocked({ results: [held], calls }, SECRET_BODY);
  assertEquals(first.blocker.kind, "read-refused");
  assertEquals(first.unchanged, false);
  assertStringIncludes(first.blocker.detail, "Must have admin rights");
  assertStringIncludes(first.blocker.detail, "admin permission");
  assertStringIncludes(first.blocker.detail, "No write was sent");
  assertEquals(calls.apply, 0);

  // Recorded: the identical refusal is an unchanged blocker with no write.
  const again = await blocked({
    results: [held],
    calls,
    knownBlockers: [{
      fingerprint: first.blocker.fingerprint,
      kind: first.blocker.kind,
    }],
  }, SECRET_BODY);
  assertEquals(again.unchanged, true);
  assertEquals(again.blocker.kind, "read-refused");
  assertEquals(calls.apply, 0);

  // A changed token role is a new fingerprint and a precise new kind.
  const lacking = await blocked({
    results: [held],
    permissions: { admin: false, maintain: true, push: true },
    knownBlockers: [{
      fingerprint: first.blocker.fingerprint,
      kind: first.blocker.kind,
    }],
  }, SECRET_BODY);
  assertEquals(lacking.unchanged, false);
  assertEquals(lacking.blocker.kind, "token-lacks-admin");
  assertStringIncludes(lacking.blocker.detail, "needs admin");
  assert(lacking.blocker.fingerprint !== first.blocker.fingerprint);
});

Deno.test("repairAdminOnlyFinding #5727 - a refused surface read in the plan names it; an unreadable role is still a blocker", async () => {
  const surface: HardenResult = {
    step: rulesetStep("POST", "rulesets"),
    status: "failed",
    detail: "gh: Not Found (HTTP 404)",
  };
  const opts = { results: [surface] };
  const error = await blocked(opts);
  assertEquals(error.blocker.kind, "read-refused");
  assertStringIncludes(error.blocker.detail, "Not Found (HTTP 404)");
  // The role read itself fails: still one fingerprinted blocker, no write.
  const result = await repairAdminOnlyFinding("o/r", RULESET_BODY, {
    ...makeDeps(opts),
    readGitHub: () => Promise.resolve(errRead("gh: Forbidden (HTTP 403)")),
  });
  assert(!result.ok && result.error instanceof RepoAdminBlockedError);
  assertEquals(result.error.blocker.kind, "read-refused");
  assertStringIncludes(result.error.blocker.detail, "Forbidden (HTTP 403)");
  assert(result.error.blocker.fingerprint !== error.blocker.fingerprint);
});

Deno.test("repairAdminOnlyFinding #5727 - an inherited ruleset is checked read-only on the organisation ruleset path", async () => {
  const s = rulesetStep("PUT", "rulesets/7");
  const inherited = {
    ok: true as const,
    value: { source_type: "Organization", source: "acme" },
  };
  const unreadable = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "HTTP 404: Not Found")],
    reads: {
      "repos/o/r/rulesets/7": inherited,
      "orgs/acme/rulesets/7": errRead(),
    },
  });
  assertEquals(unreadable.blocker.kind, "ruleset-inherited");
  assertStringIncludes(
    unreadable.blocker.detail,
    "GET orgs/acme/rulesets/7: gh: Not Found (HTTP 404)",
  );
  const readable = await blocked({
    plans: [[planned(s)]],
    apply: [refusedWrite(s, "HTTP 404: Not Found")],
    reads: {
      "repos/o/r/rulesets/7": inherited,
      "orgs/acme/rulesets/7": { ok: true, value: { id: 7 } },
    },
  });
  assertEquals(readable.blocker.kind, "ruleset-inherited");
  assertStringIncludes(
    readable.blocker.detail,
    "GET orgs/acme/rulesets/7: readable — change it at the organisation",
  );
});
