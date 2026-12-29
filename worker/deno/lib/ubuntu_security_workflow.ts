/** Guard provisioning and structural validation for managed Ubuntu jobs. */
import { parse as parseYaml } from "@std/yaml/parse";

export const UBUNTU_SECURITY_GUARD_PATH =
  ".github/scripts/ensure-ubuntu-security-floors.sh";
export const UBUNTU_SECURITY_CAPABILITY =
  "Ubuntu advisory guard placement, failure handling and current script";
const GUARD_ID = "ubuntu_security_floors";

/** Read the one implementation; a missing distribution asset fails rendering. */
export function ubuntuSecurityGuardSource(): string {
  try {
    return Deno.readTextFileSync(
      new URL(`../../../${UBUNTU_SECURITY_GUARD_PATH}`, import.meta.url),
    );
  } catch (cause) {
    throw new Error(`Cannot provision ${UBUNTU_SECURITY_GUARD_PATH}`, { cause });
  }
}

export function ubuntuSecurityFloorStep(checkoutPath = ""): string {
  return `      - name: Verify Ubuntu advisory package floors
        id: ${GUARD_ID}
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
or token creation. Keep it unconditional and fail closed. A notification using
\`failure()\` or \`always()\` must also require
\`steps.${GUARD_ID}.outcome == 'success'\` as an AND condition, with no OR bypass.
The package check does not establish that existing runner or daemon processes
have restarted onto patched code. Prefer patched hosted images.

`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Status overrides must retain success or the guard's explicit success gate. */
function retainsGuardSuccess(condition: unknown): boolean {
  if (condition === undefined || typeof condition === "boolean") return true;
  if (typeof condition !== "string") return false;
  const expression = condition.trim().replace(/^\$\{\{/, "").replace(/\}\}$/, "").trim();
  if (!/\b(?:always|failure|cancelled|success)\s*\(/.test(expression)) return true;
  if (expression.includes("||")) return false;
  return expression.split("&&").some((term) => {
    const atom = term.trim();
    return atom === "success()" ||
      atom === `steps.${GUARD_ID}.outcome == 'success'` ||
      atom === `steps.${GUARD_ID}.outcome == "success"`;
  });
}

/**
 * Inspect named catalogue jobs, or infer credentialed Ubuntu jobs in an
 * existing workflow. App workflows also guard their preparation jobs.
 * Other operating systems and job containers are outside this host guard.
 */
export function inspectUbuntuSecurityWorkflow(
  rawText: string,
  requiredJobs: readonly string[] = [],
): { jobs: string[]; problems: string[] } {
  let parsed: unknown;
  try {
    parsed = parseYaml(rawText);
  } catch {
    return { jobs: [], problems: ["workflow YAML is unreadable"] };
  }
  if (!isRecord(parsed) || !isRecord(parsed.jobs)) {
    return { jobs: [], problems: ["workflow has no jobs mapping"] };
  }
  const jobs = parsed.jobs;
  const targets = new Set(requiredJobs);
  const appWorkflow = Object.values(jobs).some((job) =>
    isRecord(job) && Array.isArray(job.steps) && job.steps.some((step) =>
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
    if (typeof runner === "string" && !runner.startsWith("ubuntu-") && !runner.includes("${{")) continue;
    const permissions = job.permissions ?? parsed.permissions;
    const write = isRecord(permissions) && Object.values(permissions).includes("write");
    const credential = /\$\{\{[^}]*\b(?:secrets\.|github\.token|steps\.[\w-]+\.outputs\.token)/.test(JSON.stringify(job));
    const guarded = Array.isArray(job.steps) && job.steps.some((step) => isRecord(step) && step.id === GUARD_ID);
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
    if (typeof job["runs-on"] !== "string" || !job["runs-on"].startsWith("ubuntu-") || job.container !== undefined) {
      report("Ubuntu hosted runner cannot be verified; do not apply this guard to Debian containers");
      continue;
    }
    const [checkout, guard, ...later] = job.steps;
    if (!isRecord(checkout) || typeof checkout.uses !== "string" || !checkout.uses.startsWith("actions/checkout@")) {
      report("checkout must be the first step");
      continue;
    }
    const path = isRecord(checkout.with) ? checkout.with.path : undefined;
    const command = `bash ${path === undefined ? "" : `${path}/`}${UBUNTU_SECURITY_GUARD_PATH}`;
    const run = isRecord(guard) && typeof guard.run === "string"
      ? guard.run.trim().replace(/^set -euo pipefail\n/, "")
      : undefined;
    if (!isRecord(guard) || guard.id !== GUARD_ID || guard.shell !== "bash" ||
      run !== command || guard.if !== undefined || guard["continue-on-error"] !== undefined) {
      report("unconditional fail-closed guard must immediately follow checkout");
      continue;
    }
    for (const step of later) {
      if (!isRecord(step) || !retainsGuardSuccess(step.if)) {
        report("later status condition can run after a guard failure");
      }
    }
  }
  return { jobs: [...targets], problems };
}
