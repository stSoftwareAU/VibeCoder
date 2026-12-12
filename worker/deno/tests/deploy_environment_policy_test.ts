/**
 * Tests for deploy_environment_policy.ts — the one owner of the
 * "default-branch-only" Environment rule (Issue #5860). The gh stub answers by
 * endpoint with the response shapes GitHub returns.
 */

import { assert, assertEquals } from "@std/assert";
import {
  type BranchPolicyRead,
  environmentBranchStatus,
  type EnvironmentRead,
  readEnvironmentBranchStatuses,
  readEnvironmentPolicy,
} from "../lib/deploy_environment_policy.ts";

const ALL_BRANCHES: EnvironmentRead = { deployment_branch_policy: null };
const CUSTOM: EnvironmentRead = {
  deployment_branch_policy: {
    protected_branches: false,
    custom_branch_policies: true,
  },
};
const main = (over: Partial<BranchPolicyRead> = {}): BranchPolicyRead => ({
  id: 7,
  name: "main",
  type: "branch",
  ...over,
});

Deno.test("environmentBranchStatus - undefined is missing", () => {
  assertEquals(environmentBranchStatus(undefined, [], "main"), "missing");
});

Deno.test("environmentBranchStatus - all branches and protected branches are not default-only", () => {
  assertEquals(
    environmentBranchStatus(ALL_BRANCHES, [], "main"),
    "not-default-branch-only",
  );
  assertEquals(
    environmentBranchStatus(
      {
        deployment_branch_policy: {
          protected_branches: true,
          custom_branch_policies: false,
        },
      },
      [],
      "main",
    ),
    "not-default-branch-only",
  );
});

Deno.test("environmentBranchStatus - custom policy naming only the default branch", () => {
  assertEquals(
    environmentBranchStatus(CUSTOM, [main()], "main"),
    "default-branch-only",
  );
  // A missing type defaults to a branch rule.
  assertEquals(
    environmentBranchStatus(CUSTOM, [{ id: 1, name: "main" }], "main"),
    "default-branch-only",
  );
});

Deno.test("environmentBranchStatus - extra, tag or empty custom policies are not default-only", () => {
  assertEquals(
    environmentBranchStatus(
      CUSTOM,
      [main(), main({ id: 8, name: "feature/*" })],
      "main",
    ),
    "not-default-branch-only",
  );
  assertEquals(
    environmentBranchStatus(CUSTOM, [main({ type: "tag" })], "main"),
    "not-default-branch-only",
  );
  assertEquals(
    environmentBranchStatus(CUSTOM, [], "main"),
    "not-default-branch-only",
  );
});

Deno.test("environmentBranchStatus - the default branch name is compared exactly", () => {
  assertEquals(
    environmentBranchStatus(CUSTOM, [main({ name: "Develop" })], "Develop"),
    "default-branch-only",
  );
  assertEquals(
    environmentBranchStatus(CUSTOM, [main()], "Develop"),
    "not-default-branch-only",
  );
});

const ENV_JSON =
  '{"name":"production","deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true},"protection_rules":[]}';
const POLICIES_JSON =
  '{"total_count":1,"branch_policies":[{"id":7,"node_id":"x","name":"main","type":"branch"}]}';

/** A gh stub that answers `api <endpoint>` from a map; others throw. */
function ghStub(answers: Record<string, string | Error>) {
  const calls: string[] = [];
  const gh = (args: string[]): Promise<string> => {
    const endpoint = args[1] ?? "";
    calls.push(endpoint);
    const answer = answers[endpoint];
    if (answer === undefined) {
      return Promise.reject(new Error(`gh: Not Found (HTTP 404)`));
    }
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  };
  return { gh, calls };
}

const ENV_ENDPOINT = "repos/org/repo/environments/production";
const POLICY_ENDPOINT =
  `${ENV_ENDPOINT}/deployment-branch-policies?per_page=100`;

Deno.test("readEnvironmentPolicy - reads the environment and its branch policies", async () => {
  const { gh } = ghStub({
    [ENV_ENDPOINT]: ENV_JSON,
    [POLICY_ENDPOINT]: POLICIES_JSON,
  });
  const read = await readEnvironmentPolicy("org/repo", "production", gh);
  assert(read.ok);
  assertEquals(read.branchPolicies.map((p) => p.name), ["main"]);
});

Deno.test("readEnvironmentBranchStatuses - default-branch-only, not called for all-branches policy list", async () => {
  const ok = ghStub({
    [ENV_ENDPOINT]: ENV_JSON,
    [POLICY_ENDPOINT]: POLICIES_JSON,
  });
  const good = await readEnvironmentBranchStatuses(
    "org/repo",
    ["production"],
    "main",
    ok.gh,
  );
  assertEquals(good.statuses.get("production"), "default-branch-only");
  assertEquals(good.failures, []);

  const open = ghStub({
    [ENV_ENDPOINT]:
      '{"name":"production","deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":false},"protection_rules":[]}',
    [POLICY_ENDPOINT]: new Error("gh: Server Error (HTTP 500)"),
  });
  const wide = await readEnvironmentBranchStatuses(
    "org/repo",
    ["production"],
    "main",
    open.gh,
  );
  assertEquals(wide.statuses.get("production"), "not-default-branch-only");
  assertEquals(wide.failures, []);
});

Deno.test("readEnvironmentBranchStatuses - a 404 is missing", async () => {
  const { gh } = ghStub({});
  const read = await readEnvironmentBranchStatuses(
    "org/repo",
    ["production"],
    "main",
    gh,
  );
  assertEquals(read.statuses.get("production"), "missing");
  assertEquals(read.failures, []);
});

Deno.test("readEnvironmentBranchStatuses - a 500 is unknown with the cause", async () => {
  const { gh } = ghStub({
    [ENV_ENDPOINT]: new Error("gh: Server Error (HTTP 500)"),
  });
  const read = await readEnvironmentBranchStatuses(
    "org/repo",
    ["production"],
    "main",
    gh,
  );
  assertEquals(read.statuses.get("production"), "unknown");
  assertEquals(read.failures.length, 1);
  assertEquals(read.failures[0]!.environment, "production");
  assert(read.failures[0]!.reason.includes("HTTP 500"));
  assert(read.failures[0]!.reason.includes(ENV_ENDPOINT));
});

Deno.test("readEnvironmentBranchStatuses - a truncated policy list is unknown", async () => {
  const { gh } = ghStub({
    [ENV_ENDPOINT]: ENV_JSON,
    [POLICY_ENDPOINT]: JSON.stringify({
      total_count: 101,
      branch_policies: Array.from(
        { length: 100 },
        (_, i) => ({ id: i, name: "main", type: "branch" }),
      ),
    }),
  });
  const read = await readEnvironmentBranchStatuses(
    "org/repo",
    ["production"],
    "main",
    gh,
  );
  assertEquals(read.statuses.get("production"), "unknown");
  assert(read.failures[0]!.reason.includes("101"));
  assert(read.failures[0]!.reason.includes("100"));
});

Deno.test("readEnvironmentBranchStatuses - keys are lower-cased and each name read once", async () => {
  const { gh } = ghStub({
    [ENV_ENDPOINT]: ENV_JSON,
    [POLICY_ENDPOINT]: POLICIES_JSON,
    "repos/org/repo/environments/Production": ENV_JSON,
    "repos/org/repo/environments/Production/deployment-branch-policies?per_page=100":
      POLICIES_JSON,
  });
  const read = await readEnvironmentBranchStatuses(
    "org/repo",
    ["Production", "production"],
    "main",
    gh,
  );
  assertEquals([...read.statuses.keys()], ["production"]);
  assertEquals(read.statuses.get("production"), "default-branch-only");
  assertEquals(read.failures, []);
});

Deno.test("readEnvironmentPolicy - a policy list missing total_count is not ok and names the field", async () => {
  const { gh } = ghStub({
    [ENV_ENDPOINT]: ENV_JSON,
    [POLICY_ENDPOINT]: '{"branch_policies":[{"id":7,"name":"main"}]}',
  });
  const read = await readEnvironmentPolicy("org/repo", "production", gh);
  assert(!read.ok);
  assertEquals(read.endpoint, POLICY_ENDPOINT);
  assert(read.detail.includes("total_count"));

  const statuses = await readEnvironmentBranchStatuses(
    "org/repo",
    ["production"],
    "main",
    gh,
  );
  assertEquals(statuses.statuses.get("production"), "unknown");
  assert(statuses.failures[0]!.reason.includes("total_count"));
});

Deno.test("readEnvironmentPolicy - a policy list missing branch_policies is not ok and names the field", async () => {
  const { gh } = ghStub({
    [ENV_ENDPOINT]: ENV_JSON,
    [POLICY_ENDPOINT]: '{"total_count":1}',
  });
  const read = await readEnvironmentPolicy("org/repo", "production", gh);
  assert(!read.ok);
  assertEquals(read.endpoint, POLICY_ENDPOINT);
  assert(read.detail.includes("branch_policies"));
});

Deno.test("readEnvironmentPolicy - a policy list that is not an object is not ok", async () => {
  const { gh } = ghStub({
    [ENV_ENDPOINT]: ENV_JSON,
    [POLICY_ENDPOINT]: "null",
  });
  const read = await readEnvironmentPolicy("org/repo", "production", gh);
  assert(!read.ok);
  assert(read.detail.includes("malformed response"));
});
