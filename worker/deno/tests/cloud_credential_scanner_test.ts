/**
 * Tests for cloud_credential_scanner.ts — native pre-filer that flags stored
 * cloud keys GitHub OIDC could replace (Issue #5862). Real scanner, in-memory
 * fixtures, synthetic names only.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { scanCloudCredentials } from "../lib/cloud_credential_scanner.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";

function deployWorkflow(
  step: string,
  opts: { env?: string; jobExtra?: string } = {},
): WorkflowFile {
  const rawText = `name: Deploy
on:
  push:
    branches: [main]
${opts.env ?? ""}
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
${opts.jobExtra ?? ""}
    steps:
${step}
`;
  return {
    path: ".github/workflows/deploy.yml",
    rawText,
    parsed: parseYaml(rawText),
    kind: "workflow",
  };
}

/** `provider:secret` for every credential reported in the file. */
function reported(file: WorkflowFile): string[] {
  return scanCloudCredentials([file]).flatMap((f) =>
    f.items.flatMap((i) =>
      i.credentials.map((c) => `${c.provider}:${c.secret}`)
    )
  );
}

const AWS_KEYS = `      - uses: aws-actions/configure-aws-credentials@v6
        with:
          aws-access-key-id: \${{ secrets.AWS_ACCESS_KEY_ID }}
          aws-secret-access-key: \${{ secrets.AWS_SECRET_ACCESS_KEY }}
          aws-region: ap-southeast-2`;

Deno.test("scanCloudCredentials - files one medium finding naming the job and secrets", () => {
  const findings = scanCloudCredentials([deployWorkflow(AWS_KEYS)]);
  assertEquals(findings.length, 1);
  const f = findings[0]!;
  assertEquals(f.findingId, "BP-CLOUD-OIDC-deploy");
  assertEquals(f.severity, "medium");
  assertEquals(f.lines, 14);
  assertEquals(f.items.map((i) => i.job), ["deploy"]);
  assertStringIncludes(f.evidence, "`AWS_ACCESS_KEY_ID` (AWS)");
  assertStringIncludes(f.evidence, "`AWS_SECRET_ACCESS_KEY` (AWS)");
});

const FLAGGED: ReadonlyArray<readonly [string, string, string[]]> = [
  [
    "an AWS login input whatever the secret is called",
    `      - uses: aws-actions/configure-aws-credentials@v6
        with:
          aws-secret-access-key: \${{ secrets.DEPLOY_KEY }}`,
    ["AWS:DEPLOY_KEY"],
  ],
  [
    "a prefixed AWS secret interpolated into a script",
    "      - run: ./deploy.sh ${{ secrets.PROD_AWS_SECRET_ACCESS_KEY }}",
    ["AWS:PROD_AWS_SECRET_ACCESS_KEY"],
  ],
  [
    "a Google service-account key",
    `      - uses: google-github-actions/auth@v3
        with:
          credentials_json: \${{ secrets.DEPLOYER }}`,
    ["Google Cloud:DEPLOYER"],
  ],
  [
    "a Google credentials variable",
    `      - run: ./deploy.sh
        env:
          KEY: \${{ secrets.GCP_SA_KEY }}`,
    ["Google Cloud:GCP_SA_KEY"],
  ],
  [
    "an Azure login with a client secret",
    `      - uses: Azure/login@v3
        with:
          creds: \${{ secrets.DEPLOYER }}`,
    ["Azure:DEPLOYER"],
  ],
  [
    "an Azure publish profile",
    `      - uses: azure/webapps-deploy@v3
        with:
          publish-profile: \${{ secrets.WEBAPP }}`,
    ["Azure:WEBAPP"],
  ],
];

for (const [name, step, expected] of FLAGGED) {
  Deno.test(`scanCloudCredentials - flags ${name}`, () => {
    assertEquals(reported(deployWorkflow(step)), expected);
  });
}

const SILENT: ReadonlyArray<readonly [string, string]> = [
  [
    "an OIDC login",
    `      - uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: \${{ vars.AWS_DEPLOY_ROLE_ARN }}`,
  ],
  [
    "a role ARN and Azure ids kept as secrets, which are identifiers",
    `      - uses: azure/login@v3
        with:
          client-id: \${{ secrets.AZURE_CLIENT_ID }}
          tenant-id: \${{ secrets.AZURE_TENANT_ID }}
      - uses: aws-actions/configure-aws-credentials@v6
        with:
          role-to-assume: \${{ secrets.AWS_ROLE_ARN }}`,
  ],
  [
    "short-lived keys passed on from a step output",
    `      - run: ./deploy.sh
        env:
          AWS_SECRET_ACCESS_KEY: \${{ steps.oidc.outputs.secret }}`,
  ],
  [
    "literal emulator keys",
    `      - run: ./test.sh
        env:
          AWS_ACCESS_KEY_ID: test
          AWS_SECRET_ACCESS_KEY: test`,
  ],
  [
    "platform tokens that have no OIDC login",
    `      - run: deno deploy --prod
        env:
          DENO_DEPLOY_TOKEN: \${{ secrets.DENO_DEPLOY_TOKEN }}
          CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}`,
  ],
  [
    "AWS-named keys for an S3-compatible store",
    `      - run: aws s3 sync dist s3://site --endpoint-url https://store.example
        env:
          AWS_ACCESS_KEY_ID: \${{ secrets.STORE_ID }}
          AWS_SECRET_ACCESS_KEY: \${{ secrets.STORE_SECRET }}`,
  ],
  [
    "a creds input on an unrelated action",
    `      - uses: example/thing@v1
        with:
          creds: \${{ secrets.THING }}`,
  ],
];

for (const [name, step] of SILENT) {
  Deno.test(`scanCloudCredentials - silent on ${name}`, () => {
    assertEquals(reported(deployWorkflow(step)), []);
  });
}

Deno.test("scanCloudCredentials - flags keys in the workflow env and passed to a reusable workflow", () => {
  const rawText = `on: workflow_dispatch
env:
  AWS_SECRET_ACCESS_KEY: \${{ secrets.SHARED }}
jobs:
  call:
    uses: example/deploy/.github/workflows/deploy.yml@v1
    secrets:
      AZURE_CLIENT_SECRET: \${{ secrets.PASSED }}
`;
  const [finding] = scanCloudCredentials([{
    path: ".github/workflows/call.yaml",
    rawText,
    parsed: parseYaml(rawText),
    kind: "workflow",
  }]);
  assertEquals(
    finding?.items.map((i) => [i.job, i.line, i.credentials[0]?.secret]),
    [[undefined, 3, "SHARED"], ["call", 8, "PASSED"]],
  );
});

Deno.test("scanCloudCredentials - honours suppressed and known-open ids", () => {
  const file = deployWorkflow(AWS_KEYS);
  for (const id of ["BP-CLOUD-OIDC-deploy", "BP-CLOUD-OIDC-deploy-deploy"]) {
    assertEquals(scanCloudCredentials([file], { suppressedIds: [id] }), []);
    assertEquals(
      scanCloudCredentials([file], { knownOpenFindingIds: [id] }),
      [],
    );
  }
});

Deno.test("scanCloudCredentials - tells the reader not to switch a live deployment early", () => {
  const [finding] = scanCloudCredentials([deployWorkflow(AWS_KEYS)]);
  assert(finding);
  assertStringIncludes(finding.suggestedFix, "Do not switch a live deployment");
});
