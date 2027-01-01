/**
 * Managed mode: a scoped token pair or no agent (Issue #6566). Synthetic keys
 * and repositories; no network.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  type AgentGhCredentialOutcome,
  provisionAgentGhCredential,
} from "../lib/agent_run_credential.ts";
import { agentRunTargetRepository } from "../lib/agent_run_target.ts";
import { runClarityAssessment } from "../lib/clarity_assessment.ts";
import {
  APP_ID,
  FakeClock,
  INSTALLATION_ID,
  keyFile,
  MINUTE,
  settle,
  withStubbedFetch,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";
import { ScopedGitHub } from "./support/agent_read_scope_fixtures.ts";

const TARGET = "stSoftwareAU/target";
const DEP = "stSoftwareAU/dep";
const OTHER = "stSoftwareAU/other";

function github(now?: () => number): ScopedGitHub {
  const gh = new ScopedGitHub([TARGET, DEP, OTHER], now);
  gh.manifests.set(
    `${TARGET}/deno.json`,
    JSON.stringify({ imports: { d: "jsr:@stsoftware/dep@^1" } }),
  );
  return gh;
}

interface Run {
  gh: ScopedGitHub;
  managed?: boolean;
  repository?: string;
  configured?: boolean;
  clock?: FakeClock;
}

/** Provision against `gh`, hand the outcome to `check`, then stop it. */
async function provision(
  run: Run,
  check: (
    outcome: AgentGhCredentialOutcome,
    waits: number[],
    warnings: string[],
  ) => Promise<void> | void,
): Promise<void> {
  await withTempDir(async (dir) => {
    const keyPath = await keyFile(dir);
    const waits: number[] = [];
    const warnings: string[] = [];
    await withStubbedFetch(run.gh.fetch, async () => {
      const outcome = await provisionAgentGhCredential({
        baseEnv: {},
        repository: run.repository,
        managed: run.managed ?? true,
        phase: "issue",
        appConfig: run.configured === false ? {} : {
          appId: APP_ID,
          installationId: INSTALLATION_ID,
          privateKeyPath: keyPath,
        },
        warn: (m) => warnings.push(m),
        makeDir: () => Deno.makeTempDir({ dir }),
        deps: {
          ...(run.clock ? { clock: run.clock } : {}),
          probe: () => Promise.resolve({ kind: "valid" }),
          checkDefaultBranch: () => Promise.resolve({ kind: "protected" }),
          sleep: (ms) => {
            waits.push(ms);
            return Promise.resolve();
          },
        },
      });
      try {
        await check(outcome, waits, warnings);
      } finally {
        if (outcome.kind === "provisioned") await outcome.stop();
      }
    });
  });
}

/** The mint bodies of the run's read tokens: repository-limited or wide. */
const readMints = (gh: ScopedGitHub) =>
  gh.mintBodies.filter((b) => b.permissions?.issues === "read");

for (
  const [name, run, cause] of [
    ["no target", {}, "named no target repository"],
    [
      "no App configuration",
      { repository: TARGET, configured: false },
      "not fully configured",
    ],
  ] as const
) {
  Deno.test(`managed: ${name} is refused (Issue #6566)`, async () => {
    const gh = github();
    await provision({ gh, ...run }, (outcome) => {
      assert(outcome.kind === "failed", outcome.kind);
      assertStringIncludes(outcome.reason, "[AGENT_GH_TOKEN_MINT_FAILED]");
      assertStringIncludes(outcome.reason, cause);
    });
    assertEquals(gh.minted, []);
  });
}

Deno.test("managed: the read token names exactly the resolved repositories, read-only (Issue #6566)", async () => {
  const gh = github();
  await provision({ gh, repository: TARGET }, (outcome) => {
    assertEquals(outcome.kind, "provisioned");
  });
  assertEquals(readMints(gh), [{
    repositories: ["dep", "target"],
    permissions: { contents: "read", metadata: "read", issues: "read" },
  }]);
  for (const body of gh.mintBodies) {
    assert(body.permissions !== undefined);
    assertEquals(body.permissions.administration, undefined);
    assertEquals(body.permissions.organization_administration, undefined);
  }
  assertEquals([...gh.revoked].sort(), [...gh.minted].sort());
});

Deno.test("managed: a read token reaching another repository is refused and revoked (Issue #6566)", async () => {
  const gh = github();
  gh.extraReadRepository = OTHER;
  await provision({ gh, repository: TARGET }, (outcome, waits) => {
    assert(outcome.kind === "failed", outcome.kind);
    assertStringIncludes(outcome.reason, OTHER);
    assertEquals(waits, []);
  });
  assertEquals([...gh.revoked].sort(), [...gh.minted].sort());
});

Deno.test("managed: a refresh asks for the same read repositories (Issue #6566)", async () => {
  const clock = new FakeClock(Date.now());
  const gh = github(() => clock.now());
  await provision({ gh, repository: TARGET, clock }, async () => {
    // A dependency declared after launch must not widen the refresh.
    gh.manifests.set(
      `${TARGET}/deno.json`,
      JSON.stringify({ imports: { o: "jsr:@stsoftware/other@^1" } }),
    );
    clock.advance(46 * MINUTE);
    await settle(() => readMints(gh).length === 2, "the refreshed read mint");
    assertEquals(readMints(gh)[1], readMints(gh)[0]);
  });
});

Deno.test("managed: a transient first failure is retried and succeeds (Issue #6566)", async () => {
  const gh = github();
  gh.installationFailures.push(502, 500);
  await provision({ gh, repository: TARGET }, (outcome, waits) => {
    assertEquals(outcome.kind, "provisioned");
    assertEquals(waits, [1_000, 4_000]);
  });
});

Deno.test("managed: a permanent failure is tried once (Issue #6566)", async () => {
  const gh = github();
  gh.installationFailures.push(404);
  await provision({ gh, repository: TARGET }, (outcome, waits) => {
    assert(outcome.kind === "failed", outcome.kind);
    assertEquals(waits, []);
  });
  assertEquals(gh.installationFailures, []);
  assertEquals(gh.minted, []);
});

Deno.test("unmanaged: no target and the installation-wide read token are unchanged (Issue #6566)", async () => {
  const gh = github();
  await provision({ gh, managed: false }, (outcome) => {
    assertEquals(outcome.kind, "no-target");
  });
  await provision({ gh, managed: false, repository: TARGET }, (outcome) => {
    assertEquals(outcome.kind, "provisioned");
  });
  assertEquals(readMints(gh), [{
    permissions: { contents: "read", metadata: "read", issues: "read" },
  }]);
});

Deno.test("target: the launch's repo counts only in managed mode and must be a slug (Issue #6566)", () => {
  assertEquals(
    agentRunTargetRepository({ managed: true, repo: TARGET }),
    TARGET,
  );
  assertEquals(
    agentRunTargetRepository({ managed: true, repo: "not-a-slug" }),
    undefined,
  );
  assertEquals(
    agentRunTargetRepository({ managed: false, repo: TARGET }),
    undefined,
  );
});

Deno.test("clarity assessment: a GitHub-free caller's choice reaches the runner (Issue #6566)", async () => {
  const seen: (string | undefined)[] = [];
  await runClarityAssessment({
    params: {
      issueTitle: "t",
      issueBody: "b",
      issueLabels: "",
      issueComments: "",
      clarificationRound: 0,
    },
    githubAccess: "none",
  }, {
    runClaude: (_prompt, opts) => {
      seen.push(opts.githubAccess);
      return Promise.resolve({ ok: false, error: new Error("stop here") });
    },
  });
  assertEquals(seen, ["none"]);
});
