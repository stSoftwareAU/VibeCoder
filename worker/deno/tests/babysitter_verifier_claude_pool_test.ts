/**
 * The babysitter's review verifier runs on the host's Claude subscription that
 * still has quota, chosen by the worker's own credential pool, as the worker
 * and the fleet PR reviewer's rounds do. Before this, the verifier's Claude
 * child inherited the host's interactive \`claude\` login. When that one
 * login's window ran out (29 November 2026), every verification failed while
 * the pool's other subscriptions sat unused.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  babysitterVerifierCredentials,
  type VerifierClaudePool,
  verifierOutageFailure,
} from "../commands/fleet_pr_babysitter.ts";
import {
  type VerifierCredentials,
  verifyBabysitterReviews,
} from "../lib/babysitter_review_verifier.ts";
import { BabysitterParked } from "../lib/babysitter_retry_state.ts";
import { BABYSITTER_AGENT_PERMISSIONS } from "../lib/fleet_babysitter_app.ts";
import type { ProviderTokenFile } from "../lib/credential_preflight.ts";
import { VERIFIER_QUOTA_REASON } from "../lib/pre_pr_verifier.ts";
import {
  fakeTokenExchange,
  withTestKey,
} from "./fixtures/babysitter_container_fakes_4770.ts";
import { makeRecordingLogger } from "./support/fake_claim_hub.ts";

const OAUTH = "CLAUDE_CODE_OAUTH_TOKEN";

/** A pool of \`count\` subscriptions whose best one with budget is \`winner\`. */
function fakePool(count: number, winner: string | null) {
  const asked: unknown[] = [];
  const pool: VerifierClaudePool = {
    candidateCount: () => Promise.resolve(count),
    selectAvailable: (options) => {
      asked.push(options);
      return Promise.resolve(
        winner === null ? null : { label: winner } as ProviderTokenFile,
      );
    },
    applySelection: (token, setEnv) => {
      setEnv(OAUTH, `token-of-${token.label}`);
      return OAUTH;
    },
  };
  return { pool, asked };
}

async function credentialsWith(
  pool: VerifierClaudePool,
  requests: Array<{ url: string; body: unknown }> = [],
) {
  let credentials: VerifierCredentials | undefined;
  await withTestKey(async (privateKeyPath) => {
    const home = await Deno.makeTempDir();
    try {
      credentials = await babysitterVerifierCredentials(
        { appId: "123", installationId: "456", privateKeyPath },
        "owner/repo",
        {
          home,
          configPath: `${home}/.config.json`,
          env: () => undefined,
          parentEnv: { PATH: "/usr/bin", [OAUTH]: "host-login-token" },
          fetchFn: fakeTokenExchange(
            {
              repositories: [{ id: 1, full_name: "owner/repo" }],
              permissions: { ...BABYSITTER_AGENT_PERMISSIONS },
            },
            requests,
          ),
          claudePool: pool,
        },
      );
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  });
  return credentials!;
}

Deno.test("the verifier runs on the pool's subscription with budget, not the host login", async () => {
  const { pool } = fakePool(3, "provider-2");
  const credentials = await credentialsWith(pool);
  assertEquals(credentials.parentEnv[OAUTH], "token-of-provider-2");
  assertEquals(credentials.parentEnv.GH_TOKEN, "ghs_agent_token");
});

Deno.test("a host without a pool keeps the environment it has", async () => {
  const { pool, asked } = fakePool(0, null);
  const credentials = await credentialsWith(pool);
  assertEquals(credentials.parentEnv[OAUTH], "host-login-token");
  assertEquals(asked.length, 0);
});

Deno.test("a pool with every subscription spent is a quota park, and mints no GitHub token", async () => {
  const { pool } = fakePool(3, null);
  const requests: Array<{ url: string; body: unknown }> = [];
  const error = await assertRejects(() => credentialsWith(pool, requests));
  assert(error instanceof Error);
  assert(error.message.includes(VERIFIER_QUOTA_REASON));
  assertEquals(requests.length, 0);

  // Composition: the verifier pass reports it as an outage, and the
  // babysitter parks on it rather than failing the pass (Issue #5072).
  const [outcome] = await verifyBabysitterReviews({
    repo: "stSoftwareAU/NEAT-AI-core",
    prNumber: 821,
    repoPath: "/tmp/checkout",
    title: "t",
    body: "b",
    baseRef: "origin/main",
    reviews: [{ id: 1, body: "**\`a.ts:1\`**: problem\n\n**Fix:** fix it" }],
    timeoutSeconds: 60,
    logger: makeRecordingLogger().logger,
  }, { credentials: () => Promise.reject(error) });
  assert(outcome?.unavailable);
  assert(verifierOutageFailure(outcome.reason) instanceof BabysitterParked);
});
