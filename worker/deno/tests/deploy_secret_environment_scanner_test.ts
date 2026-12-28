/**
 * Tests for deploy_secret_environment_scanner.ts — native pre-filer that
 * flags deploy secrets not locked to the default branch (Issue #5860).
 *
 * Every test exercises the real scanner against in-memory `WorkflowFile`
 * fixtures — no filesystem, no network.
 */

import {
  _resetSuppressionAuthorAllowlist as _clearSuppressionAllowlist,
  _resetSuppressionCommitAuthors as _clearSuppressionCommitAuthors,
  setSuppressionAuthorAllowlist as _setSuppressionAllowlist,
  setSuppressionCommitAuthors as _setSuppressionCommitAuthors,
} from "../lib/suppression_comments.ts";
import { assert, assertEquals } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import {
  DEPLOY_ENVIRONMENT_NAME,
  deployJobEnvironmentNames,
  deployJobSecretNames,
  isDeployJob,
  jobSecretNames,
  scanDeploySecretEnvironments,
  type ScanDeploySecretEnvironmentsOptions,
} from "../lib/deploy_secret_environment_scanner.ts";
import type { EnvironmentBranchStatus } from "../lib/deploy_environment_policy.ts";
import type { WorkflowFile } from "../lib/workflow_scan_common.ts";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";

function wf(
  path: string,
  rawText: string,
  kind: WorkflowFile["kind"] = "workflow",
): WorkflowFile {
  let parsed: unknown = null;
  try {
    parsed = parseYaml(rawText);
  } catch {
    parsed = null;
  }
  return { path, rawText, parsed, kind };
}

/** `production` is default-branch-only unless a test says otherwise. */
const PRODUCTION_OK: ReadonlyMap<string, EnvironmentBranchStatus> = new Map([
  ["production", "default-branch-only"],
]);

function statuses(
  ...entries: Array<[string, EnvironmentBranchStatus]>
): ReadonlyMap<string, EnvironmentBranchStatus> {
  return new Map(entries);
}

function scan(
  files: readonly WorkflowFile[],
  opts: Partial<ScanDeploySecretEnvironmentsOptions> = {},
) {
  return scanDeploySecretEnvironments(files, {
    environmentStatuses: PRODUCTION_OK,
    ...opts,
  });
}

const RELEASE = ".github/workflows/release.yml";

/** A publish workflow; `jobExtra` lines are inserted under the job. */
function publishWorkflow(
  opts: { on?: string; jobExtra?: string; run?: string; env?: string } = {},
): WorkflowFile {
  const on = opts.on ?? "on:\n  push:\n    branches: [main]";
  const extra = opts.jobExtra ? `${opts.jobExtra}\n` : "";
  const run = opts.run ?? "npm publish";
  const env = opts.env ??
    "NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}";
  return wf(
    RELEASE,
    `name: Release
${on}
jobs:
  publish:
${extra}    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: ${run}
        env:
          ${env}
`,
  );
}

Deno.test("scan - fires on a repo-level deploy secret without an environment", () => {
  const findings = scan([publishWorkflow()]);
  assertEquals(findings.length, 1);
  const f = findings[0]!;
  assertEquals(f.findingId, "BP-DEPLOY-SECRET-ENV-release");
  assertEquals(f.severity, "high");
  assertEquals(f.items.length, 1);
  const item = f.items[0]!;
  assertEquals(item.kind, "job-without-environment");
  assertEquals(item.job, "publish");
  assertEquals(item.secrets, ["NPM_TOKEN"]);
  assertEquals(item.environment, undefined);
  assertEquals(item.line, 6);
  assertEquals(f.lines, 6);
  assert(f.title.startsWith("🔴 "));
  assert(f.title.includes("`.github/workflows/release.yml`"));
  assert(f.evidence.includes("`.github/workflows/release.yml`:6 — "));
  assert(f.suggestedFix.includes("environment: production"));
  assert(f.suggestedFix.includes("gh secret set NPM_TOKEN --env production"));
  assert(f.suggestedFix.includes("gh secret delete NPM_TOKEN"));
  assert(
    f.suggestedFix.includes(
      "# best-practice-ignore: BP-DEPLOY-SECRET-ENV-release",
    ),
  );
  assert(f.whyItMatters.includes("probe-*"));
  assertEquals(DEPLOY_ENVIRONMENT_NAME, "production");
});

Deno.test("scan - silent on the Environment forms", () => {
  assertEquals(
    scan([
      publishWorkflow({ jobExtra: "    environment: production" }),
    ]),
    [],
  );
  assertEquals(
    scan([
      publishWorkflow({
        jobExtra: "    environment:\n      name: Production",
      }),
    ]),
    [],
  );
});

Deno.test("scan - an expression environment is flagged as unresolvable", () => {
  const expr = scan([
    publishWorkflow({
      jobExtra: "    environment: ${{ inputs.target }}",
    }),
  ]);
  assertEquals(expr.length, 1);
  assertEquals(expr[0]!.items[0]!.kind, "job-without-environment");
  assertEquals(expr[0]!.items[0]!.environment, "${{ inputs.target }}");
  assert(
    expr[0]!.evidence.includes(
      "names `${{ inputs.target }}`, which cannot be resolved statically",
    ),
  );
});

Deno.test("scan - production that is not default-branch-only is flagged", () => {
  const findings = scan(
    [publishWorkflow({ jobExtra: "    environment: production" })],
    {
      environmentStatuses: statuses(["production", "not-default-branch-only"]),
    },
  );
  assertEquals(findings.length, 1);
  const item = findings[0]!.items[0]!;
  assertEquals(item.kind, "environment-not-default-branch-only");
  assertEquals(item.environment, "production");
  assertEquals(item.environmentStatus, "not-default-branch-only");
  assertEquals(item.job, "publish");
  assert(
    findings[0]!.evidence.includes(
      "names `production`, whose deployment-branch policy allows more than the default branch",
    ),
  );
  assert(
    findings[0]!.suggestedFix.includes("Deployment branches and tags"),
  );
  assert(
    findings[0]!.suggestedFix.includes(
      "# best-practice-ignore: BP-DEPLOY-SECRET-ENV-release",
    ),
  );
});

Deno.test("scan - a missing Environment is flagged as not existing", () => {
  const findings = scan(
    [publishWorkflow({ jobExtra: "    environment: production" })],
    { environmentStatuses: statuses(["production", "missing"]) },
  );
  assertEquals(findings.length, 1);
  assertEquals(
    findings[0]!.items[0]!.environmentStatus,
    "missing",
  );
  assert(
    findings[0]!.evidence.includes(
      "names `production`, which does not exist in the repository",
    ),
  );
});

Deno.test("scan - any Environment name is accepted when default-branch-only", () => {
  const files = [publishWorkflow({ jobExtra: "    environment: release" })];
  assertEquals(
    scan(files, {
      environmentStatuses: statuses(["release", "default-branch-only"]),
    }),
    [],
  );
  // Positive control: the same fixture is flagged when the policy is wider.
  const flagged = scan(files, {
    environmentStatuses: statuses(["release", "not-default-branch-only"]),
  });
  assertEquals(flagged.length, 1);
  assertEquals(flagged[0]!.items[0]!.environment, "release");
});

Deno.test("scan - lookup is case-insensitive on the environment name", () => {
  assertEquals(
    scan(
      [publishWorkflow({
        jobExtra: "    environment:\n      name: Production",
      })],
    ),
    [],
  );
});

Deno.test("scan - an unknown policy read raises no item", () => {
  assertEquals(
    scan(
      [publishWorkflow({ jobExtra: "    environment: production" })],
      { environmentStatuses: statuses(["production", "unknown"]) },
    ),
    [],
  );
});

Deno.test("scan - an environment absent from the map fails closed as not read", () => {
  const findings = scan(
    [publishWorkflow({ jobExtra: "    environment: release" })],
    { environmentStatuses: new Map() },
  );
  assertEquals(findings.length, 1);
  assertEquals(
    findings[0]!.items[0]!.kind,
    "environment-not-default-branch-only",
  );
  assertEquals(findings[0]!.items[0]!.environmentStatus, "not-read");
  assert(
    findings[0]!.evidence.includes(
      "names `release`, whose deployment-branch policy was not read",
    ),
  );
});

Deno.test("deployJobEnvironmentNames - literal names of secret-reading deploy jobs only", () => {
  const multi = wf(
    ".github/workflows/multi.yml",
    `name: Multi
on:
  push:
    branches: [main]
jobs:
  zeta:
    environment: release
    runs-on: ubuntu-latest
    steps:
      - run: npm publish
        env:
          T: \${{ secrets.NPM_TOKEN }}
  alpha:
    environment:
      name: " Staging "
    runs-on: ubuntu-latest
    steps:
      - run: npm publish
        env:
          T: \${{ secrets.NPM_TOKEN }}
  dynamic:
    environment: \${{ inputs.target }}
    runs-on: ubuntu-latest
    steps:
      - run: npm publish
        env:
          T: \${{ secrets.NPM_TOKEN }}
  scanning-secrets:
    environment: scanning-secrets
    runs-on: ubuntu-latest
    steps:
      - uses: gitleaks/gitleaks-action@v2
        env:
          L: \${{ secrets.GITLEAKS_LICENSE }}
  nosecret:
    environment: nosecret
    runs-on: ubuntu-latest
    steps:
      - run: npm publish
  noenv:
    runs-on: ubuntu-latest
    steps:
      - run: npm publish
        env:
          T: \${{ secrets.NPM_TOKEN }}
`,
  );
  assert(multi.parsed !== null);
  assertEquals(deployJobEnvironmentNames([multi]), ["Staging", "release"]);
});

Deno.test("scan - GITHUB_TOKEN-only deploy and non-deploy secrets are silent", () => {
  assertEquals(
    scan([
      publishWorkflow({ env: "GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}" }),
    ]),
    [],
  );
  assertEquals(
    scan([
      wf(
        ".github/workflows/ci.yml",
        `on: pull_request
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: deno test
        env:
          CODECOV_TOKEN: \${{ secrets.CODECOV_TOKEN }}
`,
      ),
    ]),
    [],
  );
});

Deno.test("scan - toJSON(secrets) in a deploy job is flagged", () => {
  const findings = scan([
    publishWorkflow({
      env: "ALL: ${{ toJSON( secrets ) }}",
    }),
  ]);
  assertEquals(findings.length, 1);
  assertEquals(findings[0]!.items[0]!.secrets, ["toJSON(secrets)"]);
});

Deno.test("scan - push rule flags every unfiltered push form", () => {
  const forms = [
    "on: push",
    "on: [push]",
    "on:\n  push:",
    "on:\n  push:\n    tags:\n    branches-ignore: [main]",
    "on:\n  push:\n    tags-ignore: ['v*']",
    "on:\n  push:\n    branches-ignore: [main]",
    "on:\n  push:\n    paths: ['src/**']",
  ];
  for (const on of forms) {
    const file = wf(
      ".github/workflows/ci.yml",
      `${on}
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: deno test
        env:
          K: \${{ secrets.API_KEY }}
`,
    );
    const findings = scan([file]);
    assertEquals(findings.length, 1, on);
    assertEquals(findings[0]!.findingId, "BP-DEPLOY-SECRET-ENV-ci");
    assertEquals(findings[0]!.items.length, 1, on);
    const item = findings[0]!.items[0]!;
    assertEquals(item.kind, "push-without-branch-filter", on);
    assertEquals(item.job, undefined);
    assertEquals(item.secrets, ["API_KEY"]);
  }
});

Deno.test("scan - a tag-only push is not flagged: GitHub never runs it for a branch", () => {
  const scanTagPush = (filter: string) =>
    scan([wf(
      ".github/workflows/sbom.yml",
      `on:
  push:
${filter}
jobs:
  sbom:
    runs-on: ubuntu-latest
    steps:
      - run: cargo cyclonedx
        env:
          K: \${{ secrets.READ_KEY }}
`,
    )]);
  assertEquals(scanTagPush("    tags: ['v*']"), []);
  assertEquals(scanTagPush("    tags: ['v*']\n    paths: ['src/**']"), []);
  // branches-ignore brings branch pushes back, so the secret is exposed again.
  assertEquals(
    scanTagPush("    tags: ['v*']\n    branches-ignore: [main]").length,
    1,
  );
});

Deno.test("scan - push with branches or only GITHUB_TOKEN is not flagged", () => {
  const body = (on: string, secret: string) =>
    wf(
      ".github/workflows/ci.yml",
      `${on}
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: deno test
        env:
          K: \${{ secrets.${secret} }}
`,
    );
  assertEquals(
    scan([
      body("on:\n  push:\n    branches: [main]", "API_KEY"),
    ]),
    [],
  );
  assertEquals(
    scan([body("on: push", "GITHUB_TOKEN")]),
    [],
  );
});

Deno.test("scan - a publish command on a later line of a block is a deploy", () => {
  const file = wf(
    RELEASE,
    `on:
  push:
    branches: [main]
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - run: |
          cargo build --release
          echo "building"
          cargo
            publish
        env:
          CARGO_REGISTRY_TOKEN: \${{ secrets.CARGO_TOKEN }}
`,
  );
  const findings = scan([file]);
  assertEquals(findings.length, 1);
  assertEquals(findings[0]!.items[0]!.secrets, ["CARGO_TOKEN"]);
});

Deno.test("isDeployJob - look-alike text is not a deploy (word boundaries)", () => {
  assertEquals(
    isDeployJob({ steps: [{ run: 'echo "npm publishing guide"' }] }),
    false,
  );
  assertEquals(isDeployJob({ steps: [{ run: "cat docs/publish.md" }] }), false);
  assertEquals(isDeployJob({ steps: [{ run: "npm publish" }] }), true);
  assertEquals(isDeployJob({ steps: [{ run: "vercel --prod" }] }), true);
  assertEquals(isDeployJob({ steps: [{ run: "vercel build" }] }), false);
  assertEquals(
    isDeployJob({ steps: [{ run: "./gradlew build publish" }] }),
    true,
  );
  assertEquals(isDeployJob({ steps: [{ run: "mvn -B deploy" }] }), true);
  assertEquals(isDeployJob({ steps: [{ run: "mvn -B verify" }] }), false);
  assertEquals(
    isDeployJob({ steps: [{ uses: "softprops/action-gh-release@v2" }] }),
    true,
  );
  // An `environment:` key alone is not a deploy, except the deployment
  // Environment itself (Issue #5860).
  assertEquals(isDeployJob({ environment: "staging" }), false);
  assertEquals(isDeployJob({ environment: "scanning-secrets" }), false);
  assertEquals(isDeployJob({ environment: "production" }), true);
  assertEquals(isDeployJob({ environment: { name: "Production" } }), true);
  assertEquals(isDeployJob("nope"), false);
  assertEquals(isDeployJob(null), false);
});

Deno.test("isDeployJob - docker/build-push-action depends on with.push", () => {
  const job = (push: unknown) => ({
    steps: [{ uses: "docker/build-push-action@v6", with: { push } }],
  });
  assertEquals(isDeployJob(job(false)), false);
  assertEquals(isDeployJob(job("false")), false);
  assertEquals(isDeployJob(job(true)), true);
  assertEquals(isDeployJob(job("true")), true);
  assertEquals(
    isDeployJob(job("${{ github.event_name != 'pull_request' }}")),
    true,
  );
  // The action's own default for an omitted push is false: a build only.
  assertEquals(
    isDeployJob({ steps: [{ uses: "docker/build-push-action@v6" }] }),
    false,
  );
});

Deno.test("isDeployJob - docker/build-push-action outputs that publish are a deploy", () => {
  const job = (outputs: string) => ({
    steps: [{ uses: "docker/build-push-action@v6", with: { outputs } }],
  });
  assertEquals(isDeployJob(job("type=registry")), true);
  assertEquals(isDeployJob(job("type=image,name=x,push=true")), true);
  assertEquals(isDeployJob(job("type=docker")), false);
  assertEquals(isDeployJob(job("type=local,dest=out")), false);
});

Deno.test("scan - a pull_request image build that reads a registry secret and omits push is not a deploy", () => {
  const build = wf(
    ".github/workflows/build.yml",
    `name: Build
on: pull_request
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: docker/login-action@v3
        with:
          password: \${{ secrets.REGISTRY_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          context: .
`,
  );
  assertEquals(scan([build]), []);
  assertEquals(deployJobSecretNames([build]), {
    deploys: false,
    secretNames: [],
    readsAllSecrets: false,
  });
});

Deno.test("isDeployJob - hostile input returns quickly with no deploy", () => {
  assertEquals(
    isDeployJob({ steps: [{ run: "npm" + " ".repeat(50000) + "x" }] }),
    false,
  );
  assertEquals(
    isDeployJob({ steps: [{ run: "vercel" + " --x".repeat(20000) }] }),
    false,
  );
});

Deno.test("scan - a job-level reusable call is not a deploy job", () => {
  const file = wf(
    RELEASE,
    `on: push
jobs:
  call:
    uses: ./.github/workflows/publish.yml
    secrets:
      T: \${{ secrets.T }}
`,
  );
  const findings = scan([file]);
  assertEquals(findings.length, 1);
  assertEquals(findings[0]!.items.map((i) => i.kind), [
    "push-without-branch-filter",
  ]);
  assertEquals(findings[0]!.items[0]!.secrets, ["T"]);
  assertEquals(findings[0]!.items[0]!.line, 1);
});

Deno.test("scan - an in-source marker drops the item", () => {
  _setSuppressionAllowlist(["nigel"]);
  _setSuppressionCommitAuthors(["nigel"]);
  try {
    const file = wf(
      RELEASE,
      `on:
  push:
    branches: [main]
jobs:
  # best-practice-ignore: BP-DEPLOY-SECRET-ENV-release — author=nigel expires=2099-12-31 secret is environment-scoped elsewhere
  publish:
    runs-on: ubuntu-latest
    steps:
      - run: npm publish
        env:
          NODE_AUTH_TOKEN: \${{ secrets.NPM_TOKEN }}
`,
    );
    assertEquals(scan([file]), []);
  } finally {
    _clearSuppressionAllowlist();
    _clearSuppressionCommitAuthors();
  }
});

Deno.test("scan - knownOpenFindingIds and suppressedIds drop the finding", () => {
  const files = [publishWorkflow()];
  assertEquals(
    scan(files, {
      knownOpenFindingIds: ["BP-DEPLOY-SECRET-ENV-release"],
    }),
    [],
  );
  assertEquals(
    scan(files, {
      suppressedIds: ["BP-DEPLOY-SECRET-ENV-release-publish"],
    }),
    [],
  );
});

Deno.test("scan - malformed input never throws", () => {
  assertEquals(
    scan([
      { path: "a.yml", rawText: "", parsed: null, kind: "workflow" },
      { path: "b.yml", rawText: "", parsed: "x", kind: "workflow" },
      { path: "c.yml", rawText: "", parsed: { jobs: 3 }, kind: "workflow" },
      wf(".github/actions/x/action.yml", "runs: {}", "composite-action"),
    ]),
    [],
  );
});

Deno.test("jobSecretNames - sorted, unique, excludes GITHUB_TOKEN", () => {
  assertEquals(
    jobSecretNames(
      { env: { A: "${{ secrets.ZED }}" } },
      {
        steps: [{
          run: "x",
          env: {
            B: "${{ secrets.ALPHA }}",
            C: "${{ secrets.github_token }}",
            D: "${{ secrets.ALPHA }}",
            E: "${{ secrets['x'] }}",
          },
        }],
      },
    ),
    ["ALPHA", "ZED", "toJSON(secrets)"],
  );
  assertEquals(jobSecretNames(null, undefined), []);
});

Deno.test("deployJobSecretNames - names, test-only repos, and environment jobs", () => {
  assertEquals(deployJobSecretNames([publishWorkflow()]), {
    deploys: true,
    secretNames: ["NPM_TOKEN"],
    readsAllSecrets: false,
  });
  assertEquals(
    deployJobSecretNames([
      publishWorkflow({ env: "ALL: ${{ toJSON(secrets) }}" }),
    ]),
    { deploys: true, secretNames: [], readsAllSecrets: true },
  );
  assertEquals(
    deployJobSecretNames([
      publishWorkflow({ env: "ONE: ${{ secrets[inputs.name] }}" }),
    ]),
    { deploys: true, secretNames: [], readsAllSecrets: true },
  );
  assertEquals(
    deployJobSecretNames([
      wf(
        ".github/workflows/ci.yml",
        `on: pull_request
jobs:
  test:
    steps:
      - run: deno test
`,
      ),
    ]),
    { deploys: false, secretNames: [], readsAllSecrets: false },
  );
  // Already on the Environment: the owner must still confirm where the
  // secret lives, so it still counts.
  assertEquals(
    deployJobSecretNames([
      publishWorkflow({ jobExtra: "    environment: production" }),
    ]),
    { deploys: true, secretNames: ["NPM_TOKEN"], readsAllSecrets: false },
  );
});

Deno.test("scan - a gitleaks-style scan job gated by another Environment is not a deploy (Issue #5860)", () => {
  const gitleaks = wf(
    ".github/workflows/gitleaks.yml",
    `on: pull_request
jobs:
  scan:
    runs-on: ubuntu-latest
    environment: scanning-secrets
    steps:
      - uses: actions/checkout@v4
      - uses: gitleaks/gitleaks-action@v2
        env:
          GITLEAKS_LICENSE: \${{ secrets.GITLEAKS_LICENSE }}
`,
  );
  assert(gitleaks.parsed !== null);
  assertEquals(scan([gitleaks]), []);
  assertEquals(deployJobSecretNames([gitleaks]), {
    deploys: false,
    secretNames: [],
    readsAllSecrets: false,
  });

  // A publish job under another Environment is still flagged and counted.
  const staging = publishWorkflow({ jobExtra: "    environment: staging" });
  const findings = scan([gitleaks, staging], {
    environmentStatuses: statuses(["staging", "not-default-branch-only"]),
  });
  assertEquals(findings.length, 1);
  assertEquals(findings[0]!.items[0]!.environment, "staging");
  assertEquals(deployJobSecretNames([gitleaks, staging]), {
    deploys: true,
    secretNames: ["NPM_TOKEN"],
    readsAllSecrets: false,
  });
});

Deno.test("deployJobSecretNames - a deploy job that reads no secret still deploys (Issue #5860)", () => {
  // OIDC: the job authenticates with a short-lived token, no stored secret.
  const oidc = wf(
    ".github/workflows/deploy.yml",
    `name: Deploy
on:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    steps:
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::123456789012:role/deploy
          aws-region: us-east-1
      - run: aws s3 sync ./site s3://bucket
`,
  );
  assertEquals(deployJobSecretNames([oidc]), {
    deploys: true,
    secretNames: [],
    readsAllSecrets: false,
  });

  // GITHUB_TOKEN alone is the only secret the job reads.
  const releaseOnly = wf(
    ".github/workflows/release.yml",
    `name: Release
on:
  push:
    tags: ["v*"]
jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: softprops/action-gh-release@v2
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
`,
  );
  assertEquals(deployJobSecretNames([releaseOnly]), {
    deploys: true,
    secretNames: [],
    readsAllSecrets: false,
  });

  // Negative control: a test-only workflow is still not a deploy.
  const testOnly = wf(
    ".github/workflows/ci.yml",
    `on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: deno test
`,
  );
  assertEquals(deployJobSecretNames([testOnly]), {
    deploys: false,
    secretNames: [],
    readsAllSecrets: false,
  });
});

/** A Deno Deploy job shaped like the fleet's GRQ-www `deploy.yml`. */
const DENO_DEPLOY_WORKFLOW = `name: Deploy to Deno Deploy
on:
  push:
    branches: [Develop]
  workflow_dispatch:
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: denoland/setup-deno@v2
      - run: deno check main.ts
      - name: Deploy to Deno Deploy
        if: \${{ vars.DENO_DEPLOY_APP != '' }}
        env:
          DENO_DEPLOY_TOKEN: \${{ secrets.DENO_DEPLOY_TOKEN }}
        run: deno deploy --non-interactive --prod --org "$DENO_DEPLOY_ORG" --app "$DENO_DEPLOY_APP"
`;

Deno.test("scan - a Deno Deploy job is a deploy: flagged without an environment, its secret listed (Issue #5860)", () => {
  const deploy = wf(".github/workflows/deploy.yml", DENO_DEPLOY_WORKFLOW);
  assert(deploy.parsed !== null);
  assertEquals(deployJobSecretNames([deploy]), {
    deploys: true,
    secretNames: ["DENO_DEPLOY_TOKEN"],
    readsAllSecrets: false,
  });
  const findings = scan([deploy]);
  assertEquals(findings.length, 1);
  assertEquals(findings[0]!.items.map((i) => [i.kind, i.job, i.secrets]), [
    ["job-without-environment", "deploy", ["DENO_DEPLOY_TOKEN"]],
  ]);

  // The other Deno Deploy forms: the deployctl CLI and its action.
  assertEquals(
    isDeployJob({ steps: [{ run: "deployctl deploy --prod main.ts" }] }),
    true,
  );
  assertEquals(
    isDeployJob({ steps: [{ uses: "denoland/deployctl@v1" }] }),
    true,
  );
  // Look-alikes stay out.
  assertEquals(
    isDeployJob({ steps: [{ run: 'echo "see the deno deployment notes"' }] }),
    false,
  );
  assertEquals(isDeployJob({ steps: [{ run: "deno check main.ts" }] }), false);
  // The product name in an echo or a comment is prose, not the command.
  assertEquals(
    isDeployJob({ steps: [{ run: 'echo "Deployed to Deno Deploy"' }] }),
    false,
  );
  assertEquals(
    isDeployJob({ steps: [{ run: "# Deno Deploy needs the token\nnpm ci" }] }),
    false,
  );
});

Deno.test("scan - every workflow template starts compliant", () => {
  const files = WORKFLOW_SPECS
    .filter((spec) => !spec.dependabotConfig)
    .map((spec) =>
      wf(`.github/workflows/${spec.suggestedFilename}`, spec.template)
    );
  assert(files.length > 0);
  assert(files.every((f) => f.parsed !== null));
  assertEquals(scan(files), []);
});
