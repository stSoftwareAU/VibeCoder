/**
 * Native deploy-secret-environment pre-filer for the github-actions-audit
 * template (Issue #5860).
 *
 * The HashiCorp `probe-*` branch attack (December 2026): any workflow that
 * triggers on a pushed branch can read **repository-level** secrets, so an
 * attacker (or a compromised contributor token) who can push a branch can add
 * a workflow that exfiltrates every deployment credential. A deployment
 * Environment whose deployment-branch policy allows only the default branch
 * makes GitHub refuse the Environment's secrets to any other branch.
 *
 * Three checks, reported in one finding per workflow file:
 *
 *   - `job-without-environment` — a deploy job (one that publishes or
 *     releases) reads a non-`GITHUB_TOKEN` secret but declares no
 *     `environment:` (or one built from an expression, which cannot be
 *     resolved statically), so the secret must live at repository level.
 *   - `environment-not-default-branch-only` — the deploy job names an
 *     Environment, but that Environment's deployment-branch policy (read by the
 *     caller through `deploy_environment_policy.ts` and passed in as
 *     `environmentStatuses`) is not default-branch-only: it does not exist,
 *     allows more than the default branch, or was not read. Any Environment
 *     name is accepted when its policy is default-branch-only; the name alone
 *     proves nothing.
 *   - `push-without-branch-filter` — the workflow triggers on `push` without
 *     a `branches:` filter and reads a non-`GITHUB_TOKEN` secret anywhere, so
 *     every pushed branch runs with that secret in scope. A `tags:`-only push
 *     never runs for a branch and is not reported.
 *
 * Stable ids are `BP-DEPLOY-SECRET-ENV-<workflow-basename>` (one finding per
 * file) with per-item ids `…-<job>` and `…-push` used for suppression and
 * dedup through `selectLiveSteps`, exactly like the sibling pre-filers. The
 * `BP-` prefix is required for `listKnownOpenFindingIds` dedup.
 *
 * Pure aside from reading the already-parsed/raw `WorkflowFile`. Never throws
 * on malformed input. Every regex is linear: no adjacent quantifiers that can
 * match the same characters, and "same line" rules are evaluated per line.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { extractTriggerEvents } from "./artifact_upload_scanner.ts";
import type { EnvironmentBranchStatus } from "./deploy_environment_policy.ts";
import { humanWaiverAdvice } from "./suppression_comments.ts";
import { selectLiveSteps, type WorkflowFile } from "./workflow_scan_common.ts";

/** The fleet's default-branch-only deployment Environment (Issue #5860). */
export const DEPLOY_ENVIRONMENT_NAME = "production";

/** The literal entry reported for a bulk read of the `secrets` context. */
const WHOLE_CONTEXT_ENTRY = "toJSON(secrets)";

/** Commands that publish or release, matched anywhere in a `run:` text. */
const DEPLOY_COMMANDS: readonly RegExp[] = [
  /\b(?:npm|pnpm|yarn)\s+publish\b/i,
  /\bcargo\s+publish\b/i,
  /\bdeno\s+publish\b/i,
  // Case-sensitive: the CLI is lower-case, and prose names the product
  // "Deno Deploy".
  /\bdeno\s+deploy\b/,
  /\bdeployctl\s+deploy\b/,
  /\bdocker\s+(?:image\s+)?push\b/i,
  /\bpodman\s+push\b/i,
  /\bgh\s+release\s+(?:create|upload)\b/i,
  /\btwine\s+upload\b/i,
  /\bpoetry\s+publish\b/i,
  /\bgem\s+push\b/i,
  /\bterraform\s+apply\b/i,
  /\b(?:cdk|sam|serverless|sls|fly|flyctl)\s+deploy\b/i,
  /\baws\s+cloudformation\s+deploy\b/i,
  /\baws\s+s3\s+sync\b/i,
  /\bkubectl\s+apply\b/i,
  /\bhelm\s+(?:upgrade|install)\b/i,
  /\bwrangler\s+(?:deploy|publish)\b/i,
  /\bfirebase\s+deploy\b/i,
  /\bnetlify\s+deploy\b/i,
];

/** "X … Y on one line" rules: the first pattern, then the second later. */
const SAME_LINE_COMMANDS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\bvercel\b/i, /--prod\b/],
  [/\bmvn\b/i, /\bdeploy\b/i],
  [/\bgradlew?\b/i, /\bpublish\b/i],
];

/** Actions that deploy or release (lower-case, ref stripped). */
const DEPLOY_ACTIONS: ReadonlySet<string> = new Set([
  "softprops/action-gh-release",
  "ncipollo/release-action",
  "actions/deploy-pages",
  "pypa/gh-action-pypi-publish",
  "peaceiris/actions-gh-pages",
  "jamesives/github-pages-deploy-action",
  "cloudflare/wrangler-action",
  "cloudflare/pages-action",
  "denoland/deployctl",
  "aws-actions/amazon-ecs-deploy-task-definition",
  "aws-actions/aws-cloudformation-github-deploy",
  "azure/webapps-deploy",
  "google-github-actions/deploy-cloudrun",
  "google-github-actions/deploy-appengine",
]);

const BUILD_PUSH_ACTION = "docker/build-push-action";

/** One reported problem inside a workflow file. */
export interface DeploySecretEnvironmentItem {
  kind:
    | "job-without-environment"
    | "environment-not-default-branch-only"
    | "push-without-branch-filter";
  /** The job's name; set for both job kinds, undefined only for the push item. */
  job?: string;
  /** Best-effort 1-based line (job key line, or the `push` trigger line); 1 when unknown. */
  line: number;
  /** Secret names behind the item (non-GITHUB_TOKEN). */
  secrets: string[];
  /** For a job: the environment name it declares, if any. */
  environment?: string;
  /** For "environment-not-default-branch-only": why the Environment fails. */
  environmentStatus?: "missing" | "not-default-branch-only" | "not-read";
}

/** A deploy-secret-environment finding for one workflow file. */
export interface DeploySecretEnvironmentFinding {
  /** Stable id `BP-DEPLOY-SECRET-ENV-<workflow-basename slug>`. */
  findingId: string;
  workflowPath: string;
  items: readonly DeploySecretEnvironmentItem[];
  severity: "high";
  title: string;
  file: string;
  /** Line of the first item. */
  lines: number;
  whyItMatters: string;
  suggestedFix: string;
  evidence: string;
}

/** Options for {@link scanDeploySecretEnvironments}. */
export interface ScanDeploySecretEnvironmentsOptions {
  /**
   * The deployment-branch policy of each Environment the deploy jobs name,
   * keyed by lower-cased name (GitHub Environment names are case-insensitive).
   * `"unknown"` (the read failed) raises no item: the caller records the
   * skipped check. A name absent from the map fails closed as "not read".
   */
  environmentStatuses: ReadonlyMap<string, EnvironmentBranchStatus>;
  /** Stable ids suppressed by prior triage. */
  suppressedIds?: Iterable<string>;
  /** Stable ids already open as findings. */
  knownOpenFindingIds?: Iterable<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Lower-case, with each non-alphanumeric run collapsed to one hyphen. */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** A workflow file's name without its directory or extension. */
export function workflowBasename(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

function findingIdFor(path: string): string {
  return `BP-DEPLOY-SECRET-ENV-${slugify(workflowBasename(path))}`;
}

function jobItemId(path: string, job: string): string {
  return `${findingIdFor(path)}-${slugify(job)}`;
}

function pushItemId(path: string): string {
  return `${findingIdFor(path)}-push`;
}

/** JSON-stringify without ever throwing (cyclic or exotic input). */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? null) ?? "";
  } catch {
    return "";
  }
}

/** Yield the text inside every `${{ … }}` expression (linear scan). */
export function expressionTexts(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf("${{", from);
    if (open < 0) break;
    const close = text.indexOf("}}", open + 3);
    if (close < 0) break;
    out.push(text.slice(open + 3, close));
    from = close + 2;
  }
  return out;
}

/** Collect secret names (and the whole-context entry) from serialised text. */
function collectSecrets(text: string, into: Set<string>): void {
  for (const expr of expressionTexts(text)) {
    for (const m of expr.matchAll(/\bsecrets\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const name = m[1] as string;
      if (name.toUpperCase() !== "GITHUB_TOKEN") into.add(name);
    }
    if (
      /\btoJSON\(\s*secrets\s*\)/i.test(expr) || /\bsecrets\s*\[/.test(expr)
    ) {
      into.add(WHOLE_CONTEXT_ENTRY);
    }
  }
}

/**
 * Non-GITHUB_TOKEN secret names the job reads (job subtree plus
 * workflow-level `env`), sorted and unique, as written. A `toJSON(secrets)`
 * or `secrets[...]` read is reported as the literal entry `toJSON(secrets)`.
 */
export function jobSecretNames(parsed: unknown, jobValue: unknown): string[] {
  const names = new Set<string>();
  collectSecrets(safeStringify(jobValue), names);
  if (isRecord(parsed) && parsed["env"] !== undefined) {
    collectSecrets(safeStringify(parsed["env"]), names);
  }
  return [...names].sort();
}

function runTextIsDeploy(run: string): boolean {
  if (DEPLOY_COMMANDS.some((re) => re.test(run))) return true;
  for (const line of run.split("\n")) {
    for (const [first, later] of SAME_LINE_COMMANDS) {
      const m = first.exec(line);
      if (m && later.test(line.slice(m.index + m[0].length))) return true;
    }
  }
  return false;
}

function stepIsDeploy(step: unknown): boolean {
  if (!isRecord(step)) return false;
  const run = step["run"];
  if (typeof run === "string" && runTextIsDeploy(run)) return true;
  const uses = step["uses"];
  if (typeof uses === "string") {
    const at = uses.indexOf("@");
    const name = (at >= 0 ? uses.slice(0, at) : uses).trim().toLowerCase();
    if (DEPLOY_ACTIONS.has(name)) return true;
    if (name === BUILD_PUSH_ACTION) return buildPushPublishes(step["with"]);
  }
  return false;
}

/** An `outputs` entry that sends the image to a registry. */
const PUBLISHING_OUTPUT = /\btype=registry\b|\bpush=true\b/i;

/**
 * Does a docker/build-push-action step publish? Its `push` input defaults to
 * `false` (the action's own action.yml), so an omitted `push` only builds. An
 * expression is counted as publishing, since it may be true. An `outputs`
 * entry that sends the image to a registry publishes whatever `push` says.
 */
function buildPushPublishes(withBlock: unknown): boolean {
  if (!isRecord(withBlock)) return false;
  const push = withBlock["push"];
  if (push === true) return true;
  if (typeof push === "string") {
    const value = push.trim().toLowerCase();
    if (value !== "" && value !== "false") return true;
  }
  const outputs = withBlock["outputs"];
  return typeof outputs === "string" && PUBLISHING_OUTPUT.test(outputs);
}

/**
 * Does this job publish or release (the prompt's `deploy` category)? Judged
 * from its steps. An `environment:` key alone does not make a job a deploy
 * job — the fleet's gitleaks pattern gates a scan job with
 * `environment: scanning-secrets` — except the deployment Environment itself
 * (`production`), which only a deploy job is meant to name.
 */
export function isDeployJob(jobValue: unknown): boolean {
  if (!isRecord(jobValue)) return false;
  // A job-level reusable call cannot declare `environment:`; the called
  // workflow is scanned on its own.
  if (typeof jobValue["uses"] === "string") return false;
  if (isDeployEnvironment(declaredEnvironment(jobValue))) return true;
  const steps = jobValue["steps"];
  return Array.isArray(steps) && steps.some(stepIsDeploy);
}

/** The environment name a job declares, as written (undefined if none). */
function declaredEnvironment(
  jobValue: Record<string, unknown>,
): string | undefined {
  const env = jobValue["environment"];
  if (typeof env === "string") return env.trim();
  if (isRecord(env)) {
    const name = env["name"];
    if (typeof name === "string") return name.trim();
    if (typeof name === "number" || typeof name === "boolean") {
      return String(name);
    }
  }
  return undefined;
}

/**
 * The declared environment name only when it is a literal that can be looked
 * up: non-empty and free of `${{` expressions.
 */
function literalEnvironment(
  jobValue: Record<string, unknown>,
): string | undefined {
  const environment = declaredEnvironment(jobValue);
  if (environment === undefined || environment === "") return undefined;
  return environment.includes("${{") ? undefined : environment;
}

function isDeployEnvironment(name: string | undefined): boolean {
  return name !== undefined &&
    name.trim().toLowerCase() === DEPLOY_ENVIRONMENT_NAME;
}

/**
 * Over the default branch's workflow files: is there any deploy job at all
 * (with or without a secret), which secret names do those deploy jobs read
 * (names only), and does any of them read the whole secrets context
 * (`toJSON(secrets)` or `secrets[...]`), so could read any secret at all?
 */
export function deployJobSecretNames(
  files: readonly WorkflowFile[],
): { deploys: boolean; secretNames: string[]; readsAllSecrets: boolean } {
  let deploys = false;
  let readsAllSecrets = false;
  const names = new Set<string>();
  for (const file of files) {
    if (file.kind !== "workflow" || !isRecord(file.parsed)) continue;
    const jobs = file.parsed["jobs"];
    if (!isRecord(jobs)) continue;
    for (const jobValue of Object.values(jobs)) {
      if (!isDeployJob(jobValue)) continue;
      // Hardening counts every deploy job; audit check 42 still judges only
      // deploy jobs that read a secret (deployJobEnvironmentNames). Deliberate.
      deploys = true;
      const secrets = jobSecretNames(file.parsed, jobValue);
      for (const s of secrets) {
        if (s === WHOLE_CONTEXT_ENTRY) readsAllSecrets = true;
        else names.add(s);
      }
    }
  }
  return { deploys, secretNames: [...names].sort(), readsAllSecrets };
}

/**
 * The distinct literal Environment names (as written, trimmed) that deploy
 * jobs reading a non-GITHUB_TOKEN secret declare, sorted. Expressions and
 * empty names are excluded: only a literal name can be looked up.
 */
export function deployJobEnvironmentNames(
  files: readonly WorkflowFile[],
): string[] {
  const names = new Set<string>();
  for (const file of files) {
    if (file.kind !== "workflow" || !isRecord(file.parsed)) continue;
    const jobs = file.parsed["jobs"];
    if (!isRecord(jobs)) continue;
    for (const jobValue of Object.values(jobs)) {
      if (!isRecord(jobValue) || !isDeployJob(jobValue)) continue;
      if (jobSecretNames(file.parsed, jobValue).length === 0) continue;
      const environment = literalEnvironment(jobValue);
      if (environment === undefined) continue;
      names.add(environment);
    }
  }
  return [...names].sort();
}

/** Best-effort 1-based line of a job's key under `jobs:`; 1 when unknown. */
export function jobKeyLine(lines: readonly string[], job: string): number {
  let inJobs = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (!inJobs) {
      if (/^jobs\s*:/.test(line)) inJobs = true;
      continue;
    }
    if (!/^\s/.test(line)) continue;
    const t = line.trim();
    if (
      t.startsWith(`${job}:`) || t.startsWith(`"${job}":`) ||
      t.startsWith(`'${job}':`)
    ) {
      return i + 1;
    }
  }
  return 1;
}

/** Best-effort 1-based line of the `push` trigger; 1 when unknown. */
function pushTriggerLine(lines: readonly string[]): number {
  let onLine = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (/^jobs\s*:/.test(line)) break;
    if (onLine === 0 && /^['"]?on['"]?\s*:/.test(line)) {
      onLine = i + 1;
      if (/\bpush\b/.test(line)) return onLine;
      continue;
    }
    if (onLine > 0 && /^\s+['"]?push['"]?\s*(?::|,|\]|$)/.test(line)) {
      return i + 1;
    }
    if (onLine > 0 && /^\s*-\s*['"]?push['"]?\s*$/.test(line)) return i + 1;
  }
  return onLine > 0 ? onLine : 1;
}

/**
 * Is `push` a trigger that runs for any pushed branch?
 *
 * A `tags:` filter with no branch filter runs for tags only (GitHub's workflow
 * syntax: with only one of the two defined, the other kind of ref does not
 * run), so no pushed branch reaches the secret through it.
 */
function pushRunsOnAnyBranch(parsed: Record<string, unknown>): boolean {
  if (!extractTriggerEvents(parsed).includes("push")) return false;
  const on = parsed["on"];
  if (!isRecord(on)) return true;
  for (const [key, cfg] of Object.entries(on)) {
    if (key.trim().toLowerCase() !== "push") continue;
    if (!isRecord(cfg)) return true;
    if ("branches" in cfg) return false;
    return cfg["tags"] == null || "branches-ignore" in cfg;
  }
  return true;
}

/**
 * Scan every workflow file for deploy secrets that are not locked to the
 * default branch through a deployment Environment and return one
 * {@link DeploySecretEnvironmentFinding} per affected file (severity `high`).
 *
 * Only `kind === "workflow"` files with a parsed record root and a `jobs`
 * record are scanned. Findings are sorted by id; items by line.
 */
export function scanDeploySecretEnvironments(
  files: readonly WorkflowFile[],
  opts: ScanDeploySecretEnvironmentsOptions,
): DeploySecretEnvironmentFinding[] {
  const suppressed = new Set(opts.suppressedIds ?? []);
  const knownOpen = new Set(opts.knownOpenFindingIds ?? []);
  const findings: DeploySecretEnvironmentFinding[] = [];

  for (const file of files) {
    if (file.kind !== "workflow") continue;
    const parsed = file.parsed;
    if (!isRecord(parsed)) continue;
    const jobs = parsed["jobs"];
    if (!isRecord(jobs)) continue;

    const rawLines = file.rawText.split("\n");
    const items: DeploySecretEnvironmentItem[] = [];
    const allSecrets = new Set(jobSecretNames(parsed, null));

    for (const [jobName, jobValue] of Object.entries(jobs)) {
      for (const s of jobSecretNames(parsed, jobValue)) allSecrets.add(s);
      if (!isRecord(jobValue) || !isDeployJob(jobValue)) continue;
      const secrets = jobSecretNames(parsed, jobValue);
      if (secrets.length === 0) continue;
      const declared = declaredEnvironment(jobValue);
      const environment = literalEnvironment(jobValue);
      const line = jobKeyLine(rawLines, jobName);
      if (environment === undefined) {
        items.push({
          kind: "job-without-environment",
          job: jobName,
          line,
          secrets,
          ...(declared ? { environment: declared } : {}),
        });
        continue;
      }
      const status = opts.environmentStatuses.get(environment.toLowerCase());
      if (status === "default-branch-only" || status === "unknown") continue;
      items.push({
        kind: "environment-not-default-branch-only",
        job: jobName,
        line,
        secrets,
        environment,
        environmentStatus: status ?? "not-read",
      });
    }

    if (allSecrets.size > 0 && pushRunsOnAnyBranch(parsed)) {
      items.push({
        kind: "push-without-branch-filter",
        line: pushTriggerLine(rawLines),
        secrets: [...allSecrets].sort(),
      });
    }

    if (items.length === 0) continue;
    items.sort((a, b) => a.line - b.line);

    const findingId = findingIdFor(file.path);
    const live = selectLiveSteps(items, {
      file,
      findingId,
      stepId: (i) =>
        i.kind === "push-without-branch-filter"
          ? pushItemId(file.path)
          : jobItemId(file.path, i.job ?? ""),
      suppressedIds: suppressed,
      knownOpenIds: knownOpen,
    });
    if (live.length === 0) continue;
    findings.push(buildFinding(file, findingId, live));
  }

  findings.sort((a, b) => a.findingId.localeCompare(b.findingId));
  return findings;
}

function describeItem(item: DeploySecretEnvironmentItem): string {
  const names = item.secrets.map((s) => `\`${s}\``).join(", ");
  if (item.kind === "push-without-branch-filter") {
    return "the `push` trigger has no `branches:` filter while the workflow " +
      `reads ${names}`;
  }
  let env: string;
  if (item.kind === "environment-not-default-branch-only") {
    const name = `names \`${item.environment}\``;
    env = item.environmentStatus === "missing"
      ? `${name}, which does not exist in the repository`
      : item.environmentStatus === "not-default-branch-only"
      ? `${name}, whose deployment-branch policy allows more than the default branch`
      : `${name}, whose deployment-branch policy was not read`;
  } else {
    env = item.environment !== undefined
      ? `names \`${item.environment}\`, which cannot be resolved statically`
      : "declares no `environment:`";
  }
  return `deploy job \`${item.job}\` reads ${names} and ${env}`;
}

function buildFinding(
  file: WorkflowFile,
  id: string,
  items: readonly DeploySecretEnvironmentItem[],
): DeploySecretEnvironmentFinding {
  const severity = "high" as const;
  const allNames = [...new Set(items.flatMap((i) => i.secrets))]
    .filter((s) => s !== WHOLE_CONTEXT_ENTRY);
  const example = allNames[0] ?? "SECRET_NAME";
  const list = items
    .map((i) => `- line ${i.line}: ${describeItem(i)}`)
    .join("\n");
  const hasJob = items.some((i) => i.kind === "job-without-environment");
  const hasPolicy = items.some((i) =>
    i.kind === "environment-not-default-branch-only"
  );
  const hasPush = items.some((i) => i.kind === "push-without-branch-filter");

  const fixParts: string[] = [];
  if (hasJob) {
    fixParts.push(
      "Run the deploy job under the default-branch-only Environment and move " +
        "its secrets into that Environment:\n\n```yaml\njobs:\n  release:\n" +
        `    environment: ${DEPLOY_ENVIRONMENT_NAME}\n` +
        "    runs-on: ubuntu-latest\n```\n\n" +
        `Create the \`${DEPLOY_ENVIRONMENT_NAME}\` Environment under ` +
        "Settings → Environments with a deployment-branch policy that allows " +
        "only the default branch, then run " +
        `\`gh secret set ${example} --env ${DEPLOY_ENVIRONMENT_NAME}\` and ` +
        `delete the repository-level copy with \`gh secret delete ${example}\`.`,
    );
  }
  if (hasPolicy) {
    fixParts.push(
      "Restrict each named Environment to the default branch under Settings " +
        "→ Environments → Deployment branches and tags: choose *Selected " +
        "branches and tags*, add one rule naming the default branch, and add " +
        "no tag rules. Create the Environment first if it does not exist.",
    );
  }
  if (hasPush) {
    fixParts.push(
      "Add a branch filter to the `push` trigger so only the default branch " +
        "runs with these secrets:\n\n```yaml\non:\n  push:\n" +
        "    branches: [<default branch>]\n```",
    );
  }
  fixParts.push(
    humanWaiverAdvice(
      id,
      "an item is intentional and safe",
      "on or directly above the cited line",
    ),
  );

  return {
    findingId: id,
    workflowPath: file.path,
    items,
    severity,
    title: `🔴 Deployment secrets are not locked to the default branch ` +
      `(\`${file.path}\`)`,
    file: file.path,
    lines: items[0]?.line ?? 1,
    whyItMatters:
      `\`${file.path}\` exposes deployment secrets to workflows on any ` +
      "pushed branch. In the HashiCorp `probe-*` branch attack (December " +
      "2026) an attacker pushed a branch carrying a workflow that read the " +
      "repository-level secrets and sent them out. A workflow on any pushed " +
      "branch can read repository-level secrets; a deployment Environment " +
      "whose deployment-branch policy allows only the default branch makes " +
      "GitHub refuse those secrets to any other branch.\n\n" + list,
    suggestedFix: fixParts.join("\n\n"),
    evidence: items
      .map((i) => `\`${file.path}\`:${i.line} — ${describeItem(i)}`)
      .join("\n"),
  };
}
