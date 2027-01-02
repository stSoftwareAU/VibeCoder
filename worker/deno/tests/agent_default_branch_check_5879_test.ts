/**
 * Tests for the default-branch pull_request rule check that provisioning runs
 * before a write-token agent launch (Issue #5879).
 *
 * The check reads the repository's default branch rules with the run's
 * installation-wide read token. It is observability only: it warns, and it
 * never refuses a launch. GitHub is never contacted. The fetch is a fake that
 * answers by URL and by Authorization header and accepts one token only, so a
 * request made with any other token reads as unknown, never protected.
 *
 * The provisioning tests compose the real check with that fake, so a warning
 * names the outcome only if the read token was the one used. The test that
 * injects no check stubs `globalThis.fetch` with the same fake, so it reaches
 * the production default and nothing else on the network.
 *
 * Australian English spelling throughout (behaviour, authorisation, etc.)
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type AgentGhCredentialOutcome,
  type DefaultBranchRuleResult,
  DISCUSSION_PHASES,
  provisionAgentGhCredential,
} from "../lib/agent_run_credential.ts";
// The exports this change adds are read through a namespace import: a named
// import of a missing export stops the whole module loading, so against the
// base module the file would not run at all. Through the namespace they read
// as undefined there, and the provisioning tests fail by assertion instead.
import * as credential from "../lib/agent_run_credential.ts";
import type { FetchFn } from "../lib/github_app_auth.ts";
import {
  APP_ID,
  FakeClock,
  HOUR,
  INSTALLATION_ID,
  json,
  withStubbedFetch,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

const {
  AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER,
  AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER,
  checkDefaultBranchPullRequestRule,
} = credential;

const REPO = "acme/widgets";
const START = Date.UTC(2026, 11, 15, 0, 0, 0);
const READ_TOKEN = "ghs_test_read_5879";
const WRITE_TOKEN = "ghs_test_write_5879";
const REPO_URL = "https://api.github.com/repos/acme/widgets";
const RULES_URL =
  "https://api.github.com/repos/acme/widgets/rules/branches/trunk%2Fx?per_page=100";

const APP = {
  appId: APP_ID,
  installationId: INSTALLATION_ID,
  privateKeyPath: "/nonexistent/app-key-5879.pem",
};

/** What the issue-role write token is granted: contents write, within its ceiling. */
const ISSUE_ROLE_GRANT: Record<string, string> = {
  contents: "write",
  metadata: "read",
};

/** What a discussion-role write token is granted: no contents or workflow write. */
const DISCUSSION_ROLE_GRANT: Record<string, string> = {
  contents: "read",
  pull_requests: "read",
  issues: "write",
  metadata: "read",
  actions: "read",
  checks: "read",
  statuses: "read",
};

/** One canned answer: the status and the JSON body sent with it. */
interface Answer {
  status: number;
  body: unknown;
}

/** The check under test, as provisioning calls it. */
type Check = (
  repository: string,
  readToken: string,
) => Promise<DefaultBranchRuleResult>;

/**
 * A fake GitHub read API. It answers 401 to any token but `accepted`, and 404
 * to any URL without an answer, so a wrong token or a wrong path reads as
 * unknown.
 */
function fakeGitHub(
  answers: Record<string, Answer>,
  accepted: string = READ_TOKEN,
): FetchFn {
  return (input, init) => {
    const authorization = new Headers(init?.headers).get("Authorization");
    if (authorization !== `Bearer ${accepted}`) {
      return Promise.resolve(json(401, { message: "Bad credentials" }));
    }
    const answer = answers[String(input)];
    return Promise.resolve(
      answer === undefined
        ? json(404, { message: "Not Found" })
        : json(answer.status, answer.body),
    );
  };
}

/** Answers for a repository whose default branch is trunk/x, with these rules. */
function branchAnswers(rules: unknown[]): Record<string, Answer> {
  return {
    [REPO_URL]: { status: 200, body: { default_branch: "trunk/x" } },
    [RULES_URL]: { status: 200, body: rules },
  };
}

/** The real check, with its fetch replaced by `fake`. */
function checkWith(fake: FetchFn): Check {
  return (repository, readToken) =>
    checkDefaultBranchPullRequestRule(repository, readToken, fake);
}

/**
 * Provision a run with fake minting, revocation and probing, so no GitHub is
 * contacted. `checkDefaultBranch` is the check under test, or undefined to use
 * the production default; `writeGrant` is what GitHub reports granting the
 * write token.
 */
async function provision(
  root: string,
  phase: string | undefined,
  checkDefaultBranch: Check | undefined,
  warnings: string[],
  writeGrant: Record<string, string>,
): Promise<AgentGhCredentialOutcome> {
  const credDir = `${root}/run-a`;
  await Deno.mkdir(credDir, { mode: 0o700 });
  const expiresAt = new Date(START + HOUR);
  return await provisionAgentGhCredential({
    managed: false,
    baseEnv: {},
    repository: REPO,
    phase,
    appConfig: APP,
    warn: (message) => warnings.push(message),
    makeDir: () => Promise.resolve(credDir),
    deps: {
      clock: new FakeClock(START),
      mintWrite: () =>
        Promise.resolve({
          token: WRITE_TOKEN,
          expiresAt,
          permissions: writeGrant,
          repositories: [REPO],
          repositoryIds: [5879],
        }),
      mintRead: () =>
        Promise.resolve({
          token: READ_TOKEN,
          expiresAt,
          permissions: { contents: "read" },
        }),
      revoke: () => Promise.resolve(),
      probe: () => Promise.resolve({ kind: "valid" as const }),
      ...(checkDefaultBranch === undefined ? {} : { checkDefaultBranch }),
    },
  });
}

/** Stop a provisioned credential, so no timers or directories are left behind. */
async function stopIfProvisioned(
  outcome: AgentGhCredentialOutcome | undefined,
): Promise<void> {
  if (outcome?.kind === "provisioned") await outcome.stop();
}

Deno.test("checkDefaultBranchPullRequestRule reports protected when a pull_request rule applies to the default branch (Issue #5879)", async () => {
  const fetch = fakeGitHub({
    [REPO_URL]: { status: 200, body: { default_branch: "trunk/x" } },
    [RULES_URL]: {
      status: 200,
      body: [{ type: "deletion" }, { type: "pull_request" }],
    },
  });
  assertEquals(
    await checkDefaultBranchPullRequestRule(REPO, READ_TOKEN, fetch),
    { kind: "protected" },
  );
});

Deno.test("checkDefaultBranchPullRequestRule reports unprotected when only other rules apply (Issue #5879)", async () => {
  const fetch = fakeGitHub({
    [REPO_URL]: { status: 200, body: { default_branch: "trunk/x" } },
    [RULES_URL]: {
      status: 200,
      body: [{ type: "deletion" }, { type: "non_fast_forward" }],
    },
  });
  assertEquals(
    await checkDefaultBranchPullRequestRule(REPO, READ_TOKEN, fetch),
    { kind: "unprotected", branch: "trunk/x" },
  );
});

Deno.test("checkDefaultBranchPullRequestRule keeps the cause of a failed request intact when the token is empty (Issue #5879)", async () => {
  const fake: FetchFn = () => Promise.reject(new Error("connection reset"));
  assertEquals(await checkDefaultBranchPullRequestRule(REPO, "", fake), {
    kind: "unknown",
    cause: "the rules request failed: connection reset",
  });
});

Deno.test("checkDefaultBranchPullRequestRule reports unknown, never protected, when the rules cannot be read or the response is malformed (Issue #5879)", async () => {
  const repoAnswer: Record<string, Answer> = {
    [REPO_URL]: { status: 200, body: { default_branch: "trunk/x" } },
  };
  const cases: Array<[string, Record<string, Answer>, string]> = [
    [
      "the rules request answers 404",
      {
        ...repoAnswer,
        [RULES_URL]: { status: 404, body: { message: "Not Found" } },
      },
      "GitHub API returned 404 reading the rules for trunk/x",
    ],
    [
      "the repository response names no default branch",
      { [REPO_URL]: { status: 200, body: { full_name: REPO } } },
      "the repository response named no default branch",
    ],
    [
      "the rules body is not a list",
      {
        ...repoAnswer,
        [RULES_URL]: { status: 200, body: { type: "pull_request" } },
      },
      "the rules response for trunk/x was not a list",
    ],
    [
      "a rule has no type",
      {
        ...repoAnswer,
        [RULES_URL]: {
          status: 200,
          body: [{ type: "deletion" }, { ruleset_id: 7 }],
        },
      },
      "a rule in the rules response for trunk/x has no type",
    ],
    [
      "a malformed entry sits beside a pull_request rule",
      {
        ...repoAnswer,
        [RULES_URL]: {
          status: 200,
          body: [{ type: "pull_request" }, "pull_request"],
        },
      },
      "a rule in the rules response for trunk/x has no type",
    ],
    [
      "the repository request answers 403",
      { [REPO_URL]: { status: 403, body: { message: "Forbidden" } } },
      "GitHub API returned 403 reading acme/widgets",
    ],
    [
      "100 rules apply and none is a pull_request rule",
      {
        ...repoAnswer,
        [RULES_URL]: {
          status: 200,
          body: Array.from({ length: 100 }, () => ({ type: "deletion" })),
        },
      },
      "100 or more rules apply to trunk/x; not every rule may have been read",
    ],
  ];
  for (const [name, answers, cause] of cases) {
    assertEquals(
      await checkDefaultBranchPullRequestRule(
        REPO,
        READ_TOKEN,
        fakeGitHub(answers),
      ),
      { kind: "unknown", cause },
      name,
    );
  }

  // A fetch that throws, with the token in its message: the cause redacts it.
  const throwing: FetchFn = () =>
    Promise.reject(new Error(`connection reset while sending ${READ_TOKEN}`));
  const thrown = await checkDefaultBranchPullRequestRule(
    REPO,
    READ_TOKEN,
    throwing,
  );
  assertEquals(thrown, {
    kind: "unknown",
    cause:
      "the rules request failed: connection reset while sending <redacted token>",
  });
  assert(thrown.kind === "unknown");
  assert(!thrown.cause.includes(READ_TOKEN), "the cause leaked the token");
});

Deno.test("provisioning warns AGENT_DEFAULT_BRANCH_UNPROTECTED only when the check uses the read token, and still launches (Issue #5879)", async () => {
  // The fake accepts the read token only, so UNPROTECTED appears only if the
  // read token was the one used. The write token gets 401, which is UNCHECKED.
  await withTempDir(async (root) => {
    const warnings: string[] = [];
    let outcome: AgentGhCredentialOutcome | undefined;
    try {
      outcome = await provision(
        root,
        undefined,
        checkWith(fakeGitHub(branchAnswers([{ type: "deletion" }]))),
        warnings,
        ISSUE_ROLE_GRANT,
      );
      assertEquals(outcome.kind, "provisioned");
      assertEquals(warnings.length, 1);
      assert(
        warnings[0]!.startsWith(AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER),
        warnings[0],
      );
      assertStringIncludes(warnings[0]!, REPO);
      assertStringIncludes(warnings[0]!, "trunk/x");
    } finally {
      await stopIfProvisioned(outcome);
    }
  });

  // Negative control: a fake that accepts only the write token answers the
  // read token with 401, so the warning is UNCHECKED, never UNPROTECTED.
  await withTempDir(async (root) => {
    const warnings: string[] = [];
    let outcome: AgentGhCredentialOutcome | undefined;
    try {
      outcome = await provision(
        root,
        undefined,
        checkWith(
          fakeGitHub(branchAnswers([{ type: "deletion" }]), WRITE_TOKEN),
        ),
        warnings,
        ISSUE_ROLE_GRANT,
      );
      assertEquals(outcome.kind, "provisioned");
      assertEquals(warnings.length, 1);
      assert(
        warnings[0]!.startsWith(AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER),
        warnings[0],
      );
      assertStringIncludes(
        warnings[0]!,
        "GitHub API returned 401 reading acme/widgets",
      );
      assert(
        !warnings.some((message) =>
          message.startsWith(AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER)
        ),
        "the write token's answer was read as unprotected",
      );
    } finally {
      await stopIfProvisioned(outcome);
    }
  });
});

Deno.test("provisioning stays silent for a protected default branch and warns AGENT_DEFAULT_BRANCH_UNCHECKED when the rules request fails (Issue #5879)", async () => {
  await withTempDir(async (root) => {
    const warnings: string[] = [];
    let outcome: AgentGhCredentialOutcome | undefined;
    try {
      outcome = await provision(
        root,
        undefined,
        checkWith(
          fakeGitHub(
            branchAnswers([{ type: "deletion" }, { type: "pull_request" }]),
          ),
        ),
        warnings,
        ISSUE_ROLE_GRANT,
      );
      assertEquals(outcome.kind, "provisioned");
      assertEquals(warnings, []);
    } finally {
      await stopIfProvisioned(outcome);
    }
  });

  await withTempDir(async (root) => {
    const warnings: string[] = [];
    let outcome: AgentGhCredentialOutcome | undefined;
    try {
      outcome = await provision(
        root,
        undefined,
        checkWith(() =>
          Promise.reject(
            new Error(`connection reset while sending ${READ_TOKEN}`),
          )
        ),
        warnings,
        ISSUE_ROLE_GRANT,
      );
      assertEquals(outcome.kind, "provisioned");
      assertEquals(warnings.length, 1);
      assert(
        warnings[0]!.startsWith(AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER),
        warnings[0],
      );
      assertStringIncludes(warnings[0]!, REPO);
      assertStringIncludes(
        warnings[0]!,
        "the rules request failed: connection reset while sending <redacted token>",
      );
      assert(
        !warnings[0]!.includes(READ_TOKEN),
        "the warning leaked the token",
      );
    } finally {
      await stopIfProvisioned(outcome);
    }
  });
});

Deno.test("provisioning with no check injected reads the default branch rules through the production check with the read token (Issue #5879)", async () => {
  // The token-aware fake answers the rules read at the API boundary, so the warning proves the production check ran with the read token.
  const github = fakeGitHub(branchAnswers([{ type: "deletion" }]));
  await withTempDir(async (root) => {
    const warnings: string[] = [];
    let outcome: AgentGhCredentialOutcome | undefined;
    try {
      outcome = await withStubbedFetch(
        github,
        () => provision(root, undefined, undefined, warnings, ISSUE_ROLE_GRANT),
      );
      assertEquals(outcome.kind, "provisioned");
      assertEquals(warnings.length, 1);
      assert(
        warnings[0]!.startsWith(AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER),
        warnings[0],
      );
      assertStringIncludes(warnings[0]!, REPO);
      assertStringIncludes(warnings[0]!, "trunk/x");
    } finally {
      await stopIfProvisioned(outcome);
    }
  });
});

Deno.test("a run whose write token GitHub did not grant contents: write is not checked: a discussion-role run, and an issue-role run on an installation without contents: write (Issue #5879)", async () => {
  assert(DISCUSSION_PHASES.has("question"));
  // The fake would answer unprotected if asked, so a warning here would mean
  // the check ran.
  const check = checkWith(fakeGitHub(branchAnswers([{ type: "deletion" }])));

  // A discussion-role run, then an issue-role run whose installation holds only
  // contents: read, so GitHub grants no contents: write.
  for (const phase of ["question", undefined]) {
    await withTempDir(async (root) => {
      const warnings: string[] = [];
      let outcome: AgentGhCredentialOutcome | undefined;
      try {
        outcome = await provision(
          root,
          phase,
          check,
          warnings,
          DISCUSSION_ROLE_GRANT,
        );
        assertEquals(outcome.kind, "provisioned");
        assert(
          !warnings.some((message) =>
            message.startsWith(AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER) ||
            message.startsWith(AGENT_DEFAULT_BRANCH_UNCHECKED_MARKER)
          ),
          `unexpected warning for phase ${phase}: ${warnings.join(" | ")}`,
        );
      } finally {
        await stopIfProvisioned(outcome);
      }
    });
  }

  // Positive control: an issue-role run granted contents: write does check and
  // warn.
  await withTempDir(async (root) => {
    const warnings: string[] = [];
    let outcome: AgentGhCredentialOutcome | undefined;
    try {
      outcome = await provision(
        root,
        undefined,
        check,
        warnings,
        ISSUE_ROLE_GRANT,
      );
      assertEquals(outcome.kind, "provisioned");
      assertEquals(warnings.length, 1);
      assert(
        warnings[0]!.startsWith(AGENT_DEFAULT_BRANCH_UNPROTECTED_MARKER),
        warnings[0],
      );
    } finally {
      await stopIfProvisioned(outcome);
    }
  });
});
