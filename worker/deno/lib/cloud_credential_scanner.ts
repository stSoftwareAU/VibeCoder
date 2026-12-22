/**
 * Native long-lived-cloud-credential pre-filer for the github-actions-audit
 * template (Issue #5862), the decidable core of prompt check 11 for cloud
 * providers.
 *
 * A cloud key stored as a GitHub secret works from anywhere until somebody
 * rotates it. GitHub's OIDC token is minted per job, and the cloud role's
 * trust policy decides which repository and branch may use it (see
 * `docs/CLOUD-OIDC.md`). This scan reports each workflow that hands a job a
 * stored AWS, Google Cloud or Azure credential, because all three accept
 * GitHub OIDC. Platforms that do not (for example Cloudflare API tokens, or
 * the token `deno deploy` reads) are not reported.
 *
 * A credential is recognised by the name of the secret, or by the `env:` /
 * `with:` key a secret is assigned to, so `aws-access-key-id: ${{ secrets.K }}`
 * is caught whatever `K` is called. Literal values (emulator fixtures) and step
 * outputs (short-lived keys from an OIDC exchange) carry no `secrets`
 * reference and stay silent.
 *
 * One finding per workflow file, `BP-CLOUD-OIDC-<workflow-basename>`, with
 * per-item ids `…-<job>` and `…-workflow-env` for suppression and dedup. An
 * unparseable workflow is filed by the secret-exfiltration pre-filer, so it is
 * skipped here. Secret names only; the scan never sees a value.
 */

import {
  jobKeyLine,
  jobSecretNames,
  slugify,
  workflowBasename,
} from "./deploy_secret_environment_scanner.ts";
import { selectLiveSteps, type WorkflowFile } from "./workflow_scan_common.ts";

/** A cloud provider that accepts GitHub's OIDC token. */
export type OidcCloudProvider = "AWS" | "Google Cloud" | "Azure";

/**
 * Credential names, matched against a secret name or the key a secret is
 * assigned to, after upper-casing and turning `-` into `_`.
 */
const CREDENTIAL_NAMES: ReadonlyArray<readonly [OidcCloudProvider, RegExp]> = [
  ["AWS", /AWS_(?:\w*_)?(?:ACCESS|SECRET)_KEY/],
  ["Google Cloud", /(?:GCP|GCLOUD|GOOGLE)_(?:APPLICATION_)?CREDENTIALS/],
  [
    "Google Cloud",
    /(?:GCP|GCLOUD|GOOGLE)_(?:SA|SERVICE|SERVICE_ACCOUNT)_KEY/,
  ],
  // The `google-github-actions/auth` key input.
  ["Google Cloud", /^CREDENTIALS_JSON$/],
  ["Azure", /AZURE_CREDENTIALS|(?:AZURE|ARM)_CLIENT_SECRET/],
  // The `azure/webapps-deploy` input, and the usual secret name for it.
  ["Azure", /PUBLISH_PROFILE/],
];

/** One stored credential, by provider and secret name. */
export interface CloudCredential {
  provider: OidcCloudProvider;
  secret: string;
}

/** The stored cloud credentials one job (or the workflow `env:`) receives. */
export interface CloudCredentialItem {
  /** The job's name; undefined for the workflow-level `env:`. */
  job?: string;
  /** Best-effort 1-based line of the first credential. */
  line: number;
  credentials: readonly CloudCredential[];
}

/** A long-lived-cloud-credential finding for one workflow file. */
export interface CloudCredentialFinding {
  findingId: string;
  workflowPath: string;
  items: readonly CloudCredentialItem[];
  severity: "medium";
  title: string;
  file: string;
  /** Line of the first item. */
  lines: number;
  whyItMatters: string;
  suggestedFix: string;
  evidence: string;
}

/** Options for {@link scanCloudCredentials}. */
export interface ScanCloudCredentialsOptions {
  /** Stable ids suppressed by prior triage. */
  suppressedIds?: Iterable<string>;
  /** Stable ids already open as findings. */
  knownOpenFindingIds?: Iterable<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function providerOf(name: string): OidcCloudProvider | undefined {
  const normalised = name.toUpperCase().replaceAll("-", "_");
  return CREDENTIAL_NAMES.find(([, re]) => re.test(normalised))?.[0];
}

/** Collect the stored cloud credentials anywhere under `value`. */
function collectCredentials(
  key: string,
  value: unknown,
  into: Map<string, CloudCredential>,
): void {
  if (typeof value === "string") {
    const byKey = providerOf(key);
    for (const secret of jobSecretNames(undefined, value)) {
      const provider = providerOf(secret) ?? byKey;
      if (provider) into.set(`${provider} ${secret}`, { provider, secret });
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectCredentials(key, entry, into);
    return;
  }
  if (!isRecord(value)) return;
  const uses = value["uses"];
  const isAzureLogin = typeof uses === "string" && /^azure\/login@/i.test(uses);
  for (const [childKey, child] of Object.entries(value)) {
    // `creds` means an Azure client secret only on Azure's own login action.
    if (isAzureLogin && childKey === "with" && isRecord(child)) {
      collectCredentials("AZURE_CREDENTIALS", child["creds"], into);
    }
    collectCredentials(childKey, child, into);
  }
}

/**
 * The stored cloud credentials in one job, or in a workflow-level `env:`.
 *
 * SIMPLE-ON-PURPOSE: any custom endpoint clears every AWS key in the scope — upgrade when one job uses both AWS and an S3-compatible store.
 */
function credentialsIn(scope: unknown): CloudCredential[] {
  const found = new Map<string, CloudCredential>();
  collectCredentials("", scope, found);
  // An S3-compatible store (R2, MinIO) takes AWS-named keys but has no AWS
  // role to assume, so OIDC is not available there.
  const customEndpoint = /endpoint[-_]url/i.test(JSON.stringify(scope ?? null));
  return [...found.values()]
    .filter((c) => !(customEndpoint && c.provider === "AWS"))
    .sort((a, b) =>
      a.provider.localeCompare(b.provider) || a.secret.localeCompare(b.secret)
    );
}

/** First line at or after `from` that names one of the secrets. */
function credentialLine(
  lines: readonly string[],
  from: number,
  credentials: readonly CloudCredential[],
): number {
  const offset = lines.slice(from - 1).findIndex((line) =>
    credentials.some((c) => line.includes(c.secret))
  );
  return offset < 0 ? from : from + offset;
}

/**
 * Scan every workflow for stored cloud credentials that GitHub OIDC could
 * replace and return one {@link CloudCredentialFinding} per affected file
 * (severity `medium`). Findings are sorted by id; items by line.
 */
export function scanCloudCredentials(
  files: readonly WorkflowFile[],
  opts: ScanCloudCredentialsOptions = {},
): CloudCredentialFinding[] {
  const suppressedIds = new Set(opts.suppressedIds ?? []);
  const knownOpenIds = new Set(opts.knownOpenFindingIds ?? []);
  const findings: CloudCredentialFinding[] = [];

  for (const file of files) {
    if (file.kind !== "workflow" || !isRecord(file.parsed)) continue;
    const jobs = file.parsed["jobs"];
    if (!isRecord(jobs)) continue;

    const rawLines = file.rawText.split("\n");
    const items: CloudCredentialItem[] = [];
    const shared = credentialsIn(file.parsed["env"]);
    if (shared.length > 0) {
      items.push({
        line: credentialLine(rawLines, 1, shared),
        credentials: shared,
      });
    }
    for (const [job, jobValue] of Object.entries(jobs)) {
      const credentials = credentialsIn(jobValue);
      if (credentials.length === 0) continue;
      const line = credentialLine(
        rawLines,
        jobKeyLine(rawLines, job),
        credentials,
      );
      items.push({ job, line, credentials });
    }
    items.sort((a, b) => a.line - b.line);

    const findingId = `BP-CLOUD-OIDC-${slugify(workflowBasename(file.path))}`;
    const live = selectLiveSteps(items, {
      file,
      findingId,
      stepId: (item) =>
        `${findingId}-${item.job ? slugify(item.job) : "workflow-env"}`,
      suppressedIds,
      knownOpenIds,
    });
    if (live.length > 0) findings.push(buildFinding(file, findingId, live));
  }

  return findings.sort((a, b) => a.findingId.localeCompare(b.findingId));
}

function describeItem(item: CloudCredentialItem): string {
  const where = item.job ? `job \`${item.job}\`` : "the workflow-level `env:`";
  const what = item.credentials.map((c) => `\`${c.secret}\` (${c.provider})`);
  return `${where} reads ${what.join(", ")}`;
}

function buildFinding(
  file: WorkflowFile,
  findingId: string,
  items: readonly CloudCredentialItem[],
): CloudCredentialFinding {
  const providers = [
    ...new Set(items.flatMap((i) => i.credentials.map((c) => c.provider))),
  ].sort();
  const lines = (items[0] as CloudCredentialItem).line;
  return {
    findingId,
    workflowPath: file.path,
    items,
    severity: "medium",
    title: `Replace the stored ${
      providers.join(" and ")
    } credential with OIDC in ${file.path}`,
    file: file.path,
    lines,
    whyItMatters:
      "A cloud key stored as a secret works from anywhere until it is " +
      "rotated, so one leaked workflow run hands over the account. With " +
      "GitHub OIDC there is no key to steal: the provider issues short-lived " +
      "credentials only to the repository and branch its trust policy names.",
    suggestedFix:
      "Use the provider's official login action, pinned to a commit SHA, with " +
      "`id-token: write` on the deploying job only. Templates and trust " +
      "conditions: " +
      "https://github.com/stSoftwareAU/VibeCoder/blob/main/docs/CLOUD-OIDC.md. " +
      "Do not switch a live deployment, or delete its stored key, until an " +
      "authorised operator has verified the role's trust policy and the way " +
      "back.",
    evidence: items.map((i) => `${file.path}:${i.line}: ${describeItem(i)}`)
      .join("\n"),
  };
}
