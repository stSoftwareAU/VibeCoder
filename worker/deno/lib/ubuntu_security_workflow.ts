/** Guard provisioning and structural validation for managed Ubuntu jobs. */
// Reviewer entry points load the catalogue outside the worker's import map.
// deno-lint-ignore no-import-prefix
import { parse as parseYaml } from "jsr:@std/yaml@^1.0.12/parse";

export const UBUNTU_SECURITY_GUARD_PATH =
  ".github/scripts/ensure-ubuntu-security-floors.sh";
export const UBUNTU_SECURITY_CAPABILITY =
  "Ubuntu advisory guard placement, failure handling and current script";
export const UBUNTU_SECURITY_ROLLOUT_MARKER =
  '<!-- vibe-ubuntu-security-floors version="3" -->';
const GUARD_ID = "ubuntu_security_floors";

/** Read the one implementation; a missing distribution asset fails rendering. */
export function ubuntuSecurityGuardSource(): string {
  try {
    return Deno.readTextFileSync(
      new URL(`../../../${UBUNTU_SECURITY_GUARD_PATH}`, import.meta.url),
    );
  } catch (cause) {
    throw new Error(`Cannot provision ${UBUNTU_SECURITY_GUARD_PATH}`, {
      cause,
    });
  }
}

export function ubuntuSecurityFloorStep(checkoutPath = ""): string {
  return `      - name: Verify Ubuntu advisory package floors
        id: ${GUARD_ID}
        timeout-minutes: 4
        shell: bash
        run: bash ${checkoutPath}${UBUNTU_SECURITY_GUARD_PATH}
`;
}

/** Ship the script and its consumers atomically, or land the script first. */
export function ubuntuSecurityAssetSection(): string {
  return `### Required Ubuntu guard asset

Save this script **verbatim** as \`${UBUNTU_SECURITY_GUARD_PATH}\` in the
**same commit** as the dependent workflow changes. If separate PRs are needed,
merge the script first; a workflow must never reference an absent guard.
Replace an outdated copy with this version. No download or external action is needed.

\`\`\`bash
${ubuntuSecurityGuardSource().trimEnd()}
\`\`\`

The guard must run immediately after checkout, before tooling, patch application
or token creation, and fail closed. Keep it unconditional, except an optional
Cargo job may use \`hashFiles('Cargo.toml') != ''\` when every later step retains
that same condition as a top-level AND term. Status overrides must retain
\`success()\` or \`steps.${GUARD_ID}.outcome == 'success'\` as a top-level AND
condition, with no OR bypass. Use the guard outcome for notifications of later
failures: normal job success would suppress those notifications.
The package check does not establish that existing runner or daemon processes
have restarted onto patched code. Prefer patched hosted images.

`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Split top-level AND terms, rejecting OR bypasses and malformed expressions. */
function conjuncts(expression: string | undefined): string[] {
  if (expression === undefined) return [];
  const terms: string[] = [];
  let quote = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expression.length; i++) {
    const c = expression[i];
    if (c === "'") {
      if (quote && expression[i + 1] === "'") i++;
      else quote = !quote;
    } else if (!quote) {
      if (c === "(") depth++;
      else if (c === ")" && --depth < 0) return [];
      else if (depth === 0 && expression.slice(i, i + 2) === "||") return [];
      else if (depth === 0 && expression.slice(i, i + 2) === "&&") {
        terms.push(expression.slice(start, i).trim());
        start = ++i + 1;
      }
    }
  }
  if (quote || depth !== 0) return [];
  terms.push(expression.slice(start).trim());
  return terms;
}

/** Status overrides must retain success or the guard's explicit success gate. */
function retainsGuardSuccess(condition: unknown): boolean {
  if (condition === undefined || typeof condition === "boolean") return true;
  if (typeof condition !== "string") return false;
  const expression = conditionExpression(condition);
  if (expression === undefined) return false;
  if (!/\b(?:always|failure|cancelled|success)\s*\(/i.test(expression)) {
    return true;
  }
  return conjuncts(expression).some((atom) => {
    return atom === "success()" ||
      atom === `steps.${GUARD_ID}.outcome == 'success'`;
  });
}

/**
 * Return a condition's expression, or `undefined` when it cannot be verified.
 *
 * GitHub treats any character outside `${{ }}`, including a block scalar's
 * trailing newline, as string text, which makes the whole condition true. Only
 * a bare expression or exactly one full wrapper is therefore readable.
 */
function conditionExpression(condition: string): string | undefined {
  const wrapped = condition.startsWith("${{") && condition.endsWith("}}");
  const expression = wrapped ? condition.slice(3, -2) : condition;
  if (expression.includes("${{") || expression.includes("}}")) return undefined;
  return expression.trim();
}

/** `secrets.GITHUB_TOKEN` or `secrets['GITHUB_TOKEN']`, in any case. */
const BUILT_IN_TOKEN =
  /secrets(?:\.github_token(?![\w-])|\[\\?["']github_token\\?["']\])/gi;

function referencesCredential(job: Record<string, unknown>): boolean {
  return JSON.stringify(job).split("${{").slice(1).some((fragment) => {
    // The built-in token, however it is written, is the read-only job token,
    // not a credential that selects the job (PR #6343 review).
    const expression = fragment.split("}}", 1)[0]!.replace(/\s/g, "")
      .replace(BUILT_IN_TOKEN, "");
    return expression.includes("secrets.") || expression.includes("secrets[") ||
      expression.includes(".outputs.token");
  });
}

/**
 * Inspect secret-bearing/write-granted Ubuntu jobs and App preparation jobs.
 * A built-in read-only GitHub token alone does not select an unguarded job.
 * Other operating systems and job containers are outside this host guard.
 */
export function inspectUbuntuSecurityWorkflow(
  rawText: string,
): { jobs: string[]; problems: string[] } {
  let parsed: unknown;
  try {
    parsed = parseYaml(rawText);
  } catch {
    return { jobs: [], problems: ["workflow YAML is unreadable"] };
  }
  if (
    !isRecord(parsed) || !isRecord(parsed.jobs) ||
    Object.keys(parsed.jobs).length === 0
  ) {
    return { jobs: [], problems: ["workflow has no jobs mapping"] };
  }
  const jobs = parsed.jobs;
  const targets = new Set<string>();
  const appWorkflow = Object.values(jobs).some((job) =>
    isRecord(job) && Array.isArray(job.steps) &&
    job.steps.some((step) =>
      isRecord(step) && typeof step.uses === "string" &&
      step.uses.startsWith("actions/create-github-app-token@")
    )
  );
  for (const [name, job] of Object.entries(jobs)) {
    if (!isRecord(job)) {
      targets.add(name);
      continue;
    }
    const runner = job["runs-on"];
    // Reusable jobs, other OSes and containers do not execute on this host.
    if (job.uses !== undefined || job.container !== undefined) continue;
    if (
      typeof runner === "string" && !runner.startsWith("ubuntu-") &&
      !runner.includes("${{")
    ) continue;
    const permissions = job.permissions ?? parsed.permissions;
    const write = permissions === "write-all" ||
      isRecord(permissions) && Object.values(permissions).includes("write");
    const credential = referencesCredential(job) ||
      isRecord(parsed.env) && referencesCredential(parsed.env);
    const guarded = Array.isArray(job.steps) &&
      job.steps.some((step) => isRecord(step) && step.id === GUARD_ID);
    if (appWorkflow || write || credential || guarded) targets.add(name);
  }
  const problems: string[] = [];
  for (const name of targets) {
    const job = jobs[name];
    const report = (reason: string) => problems.push(`${name}: ${reason}`);
    if (!isRecord(job) || !Array.isArray(job.steps)) {
      report("required job or steps are missing");
      continue;
    }
    if (
      typeof job["runs-on"] !== "string" ||
      !job["runs-on"].startsWith("ubuntu-") || job.container !== undefined
    ) {
      report(
        "Ubuntu hosted runner cannot be verified; do not apply this guard to Debian containers",
      );
      continue;
    }
    const [checkout, guard, ...later] = job.steps;
    if (
      !isRecord(checkout) || typeof checkout.uses !== "string" ||
      !checkout.uses.startsWith("actions/checkout@")
    ) {
      report("checkout must be the first step");
      continue;
    }
    const path = isRecord(checkout.with) ? checkout.with.path : undefined;
    const command = `bash ${
      path === undefined ? "" : `${path}/`
    }${UBUNTU_SECURITY_GUARD_PATH}`;
    const run = isRecord(guard) && typeof guard.run === "string"
      ? guard.run.trim().replace(/^set -euo pipefail\n/, "")
      : undefined;
    const workflowDefaults =
      isRecord(parsed.defaults) && isRecord(parsed.defaults.run)
        ? parsed.defaults.run
        : {};
    const jobDefaults = isRecord(job.defaults) && isRecord(job.defaults.run)
      ? job.defaults.run
      : {};
    const runDefaults = { ...workflowDefaults, ...jobDefaults };
    const manifestCondition = "hashFiles('Cargo.toml') != ''";
    const mirroredManifest = isRecord(guard) && typeof guard.if === "string" &&
      conditionExpression(guard.if) === manifestCondition &&
      later.every((step) =>
        isRecord(step) && typeof step.if === "string" &&
        conjuncts(conditionExpression(step.if)).includes(manifestCondition)
      );
    if (
      !isRecord(guard) || guard.id !== GUARD_ID ||
      (guard.shell !== undefined && guard.shell !== "bash") ||
      (guard.shell === undefined && runDefaults.shell !== undefined &&
        runDefaults.shell !== "bash") ||
      guard["working-directory"] !== undefined ||
      runDefaults["working-directory"] !== undefined ||
      run !== command || guard.if !== undefined && !mirroredManifest ||
      guard["continue-on-error"] !== undefined
    ) {
      report(
        "unconditional or uniformly manifest-gated fail-closed guard must immediately follow checkout",
      );
      continue;
    }
    for (const step of later) {
      if (!isRecord(step) || !retainsGuardSuccess(step.if)) {
        report(
          "later status condition is not verified safe after a guard failure",
        );
      }
    }
  }
  return { jobs: [...targets], problems };
}
