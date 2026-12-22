/**
 * Synthetic acceptance for the templates in `docs/CLOUD-OIDC.md` (Issue
 * #5862). Each documented trust condition is evaluated against made-up GitHub
 * token claims, and the documented workflow is run through the audit's own
 * scanners. No cloud account and no network.
 *
 * These checks show the documented conditions say what they should. They do
 * not show that a provider enforces them; #6004 owns that evidence.
 */

import { assert, assertEquals } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { scanCloudCredentials } from "../lib/cloud_credential_scanner.ts";
import { scanDeploySecretEnvironments } from "../lib/deploy_secret_environment_scanner.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

const DOC = await Deno.readTextFile(
  new URL("../../../docs/CLOUD-OIDC.md", import.meta.url),
);

/** The fenced block that follows `<!-- cloud-oidc: name -->`. */
function block(name: string): string {
  const found = DOC.split(`<!-- cloud-oidc: ${name} -->`)[1]
    ?.match(/^\s*```\w+\n([\s\S]*?)\n```/)?.[1];
  assert(found, `docs/CLOUD-OIDC.md has no ${name} block`);
  return found;
}

type Claims = Record<string, string>;

/** Claims of a deploy job; a claim that is absent from the token is omitted. */
function claims(overrides: Claims = {}, omit: string[] = []): Claims {
  const all: Claims = {
    repo: "OWNER/REPO",
    repository_id: "456789",
    ref: "refs/heads/main",
    environment: "production",
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(all).filter(([key]) => !omit.includes(key)),
  );
}

/** GitHub's subject: the default form, or the customised claim keys. */
function subject(c: Claims, keys: string[] = ["repo", "context"]): string {
  const context = c.environment
    ? `environment:${c.environment}`
    : `ref:${c.ref}`;
  return keys.map((k) => k === "context" ? context : `${k}:${c[k]}`).join(":");
}

function awsAllows(c: Claims): boolean {
  const statement = JSON.parse(block("aws-trust")).Statement[0];
  assertEquals(Object.keys(statement.Condition), ["StringEquals"]);
  const token: Claims = { ...c, aud: "sts.amazonaws.com", sub: subject(c) };
  return Object.entries(statement.Condition.StringEquals).every(
    ([key, value]) =>
      token[key.replace("token.actions.githubusercontent.com:", "")] === value,
  );
}

function gcpAllows(c: Claims): boolean {
  return block("gcp-condition").split(" && ").every((term) => {
    const m = term.match(/^assertion\.(\w+) == '([^']+)'$/);
    assert(m, `unexpected term: ${term}`);
    return c[m[1]!] === m[2];
  });
}

function azureAllows(c: Claims): boolean {
  const keys = JSON.parse(block("azure-subject")).include_claim_keys;
  return JSON.parse(block("azure-trust")).subject === subject(c, keys);
}

const PROVIDERS = {
  AWS: awsAllows,
  "Google Cloud": gcpAllows,
  Azure: azureAllows,
};

const REFUSED: ReadonlyArray<readonly [string, Claims]> = [
  // The case an Environment-only subject lets through.
  [
    "another branch that still names production",
    claims({ ref: "refs/heads/probe-1" }),
  ],
  [
    "another branch without an environment",
    claims({ ref: "refs/heads/probe-1" }, ["environment"]),
  ],
  ["a pull request", claims({ ref: "refs/pull/7/merge" })],
  ["a tag", claims({ ref: "refs/tags/main" })],
  ["the default branch without the environment", claims({}, ["environment"])],
  [
    "another repository",
    claims({ repo: "OWNER/OTHER", repository_id: "111111" }),
  ],
];

for (const [provider, allows] of Object.entries(PROVIDERS)) {
  Deno.test(`CLOUD-OIDC - ${provider} trust accepts only the default-branch deployment`, () => {
    assert(allows(claims()), "the default branch must be accepted");
    for (const [name, token] of REFUSED) {
      assertEquals(allows(token), false, `must refuse ${name}`);
    }
  });
}

// deno-lint-ignore no-explicit-any
type Yaml = any;

for (const provider of ["aws", "gcp", "azure"]) {
  Deno.test(`CLOUD-OIDC - the ${provider} workflow template is inactive, scoped and key-free`, () => {
    const rawText = block("workflow") + "\n" +
      block(`${provider}-login`).replace(/^/gm, "      ");
    const parsed = parseYaml(rawText) as Yaml;
    const job = parsed.jobs.deploy;
    assertEquals(job.steps.length, 2);

    // Off until an operator opts in, and only ever on the default branch.
    assertEquals(
      job.if,
      "github.ref == 'refs/heads/main' && vars.CLOUD_DEPLOY_ENABLED == 'true'",
    );
    assertEquals(parsed.on.push.branches, ["main"]);
    assertEquals(job.environment, "production");

    // The token is available to this job alone.
    assertEquals(parsed.permissions, { contents: "read" });
    assertEquals(job.permissions, { contents: "read", "id-token": "write" });

    for (const step of job.steps) assert(/@[0-9a-f]{40}$/.test(step.uses));
    assertEquals(rawText.includes("secrets."), false);

    const file: WorkflowFile = {
      path: ".github/workflows/deploy.yml",
      rawText,
      parsed,
      kind: "workflow",
    };
    assertEquals(scanCloudCredentials([file]), []);
    assertEquals(
      scanDeploySecretEnvironments([file], { environmentStatuses: new Map() }),
      [],
    );
  });
}
