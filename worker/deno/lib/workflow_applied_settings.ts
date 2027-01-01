/**
 * Compare what workflows declare with the settings GitHub actually applies
 * (Issue #6567). Read-only: every call is a plain `api` GET, made only when a
 * declared workflow needs it. A setting that cannot be read is "unknown",
 * reported through `onLookupFailure`: never a difference, never a pass.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { isRecord } from "./artifact_upload_scanner.ts";
import { readEnvironmentPolicy } from "./deploy_environment_policy.ts";
import {
  isRecoveryOrDiagnostic,
  type WorkflowRunMode,
  workflowRunMode,
} from "./workflow_run_mode.ts";
import type { GhCommandFn, WorkflowFile } from "./workflow_scan_common.ts";

/** One applied setting that contradicts a declared workflow. */
export interface AppliedSettingDifference {
  setting: string;
  detail: string;
}

/** Options for {@link compareAppliedSettings}. */
export interface CompareAppliedSettingsOptions {
  defaultBranch: string;
  onLookupFailure: (what: string, reason: string) => void;
}

interface Workflow {
  file: WorkflowFile;
  mode: WorkflowRunMode;
  jobs: Array<[string, Record<string, unknown>]>;
}

interface Context {
  repo: string;
  gh: GhCommandFn;
  options: CompareAppliedSettingsOptions;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jobsOf(parsed: unknown): Array<[string, Record<string, unknown>]> {
  if (!isRecord(parsed) || !isRecord(parsed["jobs"])) return [];
  return Object.entries(parsed["jobs"]).filter(
    (entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]),
  );
}

/** A string with no `${{ }}` expression in it, else undefined. */
function literal(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" && !value.includes("${{")
    ? value
    : undefined;
}

/** GET `endpoint` as JSON; a failure is reported and yields `ok: false`. */
async function readApplied(
  ctx: Context,
  endpoint: string,
  what: string,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  try {
    const value: unknown = JSON.parse(await ctx.gh(["api", endpoint]));
    return { ok: true, value };
  } catch (error) {
    ctx.options.onLookupFailure(what, messageOf(error));
    return { ok: false };
  }
}

/** Required reviewers on an Environment an automated job deploys to. */
async function compareEnvironments(
  ctx: Context,
  workflows: readonly Workflow[],
): Promise<AppliedSettingDifference[]> {
  const environments = new Map<
    string,
    { name: string; jobs: Array<{ id: string; path: string }> }
  >();
  for (const { file, mode, jobs } of workflows) {
    if (mode !== "automated" && mode !== "reusable-only") continue;
    if (isRecoveryOrDiagnostic(file)) continue;
    for (const [id, job] of jobs) {
      const declared = job["environment"];
      const name = literal(
        isRecord(declared) ? declared["name"] : declared,
      );
      if (name === undefined) continue;
      const key = name.toLowerCase();
      const entry = environments.get(key) ?? { name, jobs: [] };
      entry.jobs.push({ id, path: file.path });
      environments.set(key, entry);
    }
  }

  const out: AppliedSettingDifference[] = [];
  for (const { name, jobs } of environments.values()) {
    const fail = (reason: string) =>
      ctx.options.onLookupFailure(`environments/${name}`, reason);
    let reviewed: boolean;
    try {
      const read = await readEnvironmentPolicy(ctx.repo, name, ctx.gh);
      if (!read.ok) {
        fail(read.detail);
        continue;
      }
      // A missing Environment is another check's business.
      if (read.environment === undefined) continue;
      const environment: unknown = read.environment;
      if (!isRecord(environment)) {
        fail("malformed response: not an object");
        continue;
      }
      const rules = environment["protection_rules"] ?? [];
      if (!Array.isArray(rules) || !rules.every(isRecord)) {
        fail("malformed response: `protection_rules` is not a list of rules");
        continue;
      }
      const required = rules.filter((r) => r["type"] === "required_reviewers");
      if (!required.every((r) => Array.isArray(r["reviewers"]))) {
        fail("malformed response: `required_reviewers` without `reviewers`");
        continue;
      }
      reviewed = required.some((r) => (r["reviewers"] as unknown[]).length > 0);
    } catch (error) {
      fail(messageOf(error));
      continue;
    }
    if (!reviewed) continue;
    for (const { id, path } of jobs) {
      out.push({
        setting: `environment:${name}`,
        detail: `the \`${name}\` Environment has required reviewers, so the ` +
          `automated job \`${id}\` in \`${path}\` waits for a person`,
      });
    }
  }
  return out;
}

/** Automated workflows that GitHub has disabled. */
async function compareWorkflowStates(
  ctx: Context,
  workflows: readonly Workflow[],
): Promise<AppliedSettingDifference[]> {
  const automated = new Set(
    workflows.filter((w) => w.mode === "automated").map((w) => w.file.path),
  );
  if (automated.size === 0) return [];

  const what = "actions/workflows";
  const read = await readApplied(
    ctx,
    `repos/${ctx.repo}/actions/workflows?per_page=100`,
    what,
  );
  if (!read.ok) return [];
  const fail = (reason: string) => {
    ctx.options.onLookupFailure(what, reason);
    return [];
  };
  const list = read.value;
  if (!isRecord(list)) return fail("malformed response: not an object");
  const total = list["total_count"];
  const records = list["workflows"];
  if (typeof total !== "number") {
    return fail("malformed response: missing `total_count`");
  }
  if (!Array.isArray(records)) {
    return fail("malformed response: missing `workflows`");
  }
  const states: Array<{ path: string; state: string }> = [];
  for (const record of records) {
    if (
      !isRecord(record) || typeof record["path"] !== "string" ||
      typeof record["state"] !== "string"
    ) {
      return fail("malformed response: a workflow without `path` and `state`");
    }
    states.push({ path: record["path"], state: record["state"] });
  }
  if (total > records.length) {
    return fail(`${total} workflows, only ${records.length} were read`);
  }
  return states
    .filter((s) => automated.has(s.path) && s.state.startsWith("disabled"))
    .map((s) => ({
      setting: `workflow:${s.path}`,
      detail:
        `\`${s.path}\` declares automation but GitHub has it \`${s.state}\``,
    }));
}

/** One page of branch rules; a full one may not be the whole list. */
const RULES_PAGE_SIZE = 100;

/** Required checks that only a manually dispatched workflow reports. */
async function compareRequiredChecks(
  ctx: Context,
  workflows: readonly Workflow[],
): Promise<AppliedSettingDifference[]> {
  const checkName = (id: string, job: Record<string, unknown>) =>
    literal(job["name"]) ?? id;
  const manual = new Map<string, string[]>();
  const automated = new Set<string>();
  for (const { file, mode, jobs } of workflows) {
    for (const [id, job] of jobs) {
      const check = checkName(id, job);
      if (mode === "automated") automated.add(check);
      if (mode !== "manual-only") continue;
      const where = `job \`${id}\` in \`${file.path}\``;
      manual.set(check, [...(manual.get(check) ?? []), where]);
    }
  }
  if (!workflows.some((w) => w.mode === "manual-only")) return [];

  const branch = ctx.options.defaultBranch;
  const what = `rules/branches/${branch}`;
  const read = await readApplied(
    ctx,
    `repos/${ctx.repo}/rules/branches/${encodeURIComponent(branch)}` +
      `?per_page=${RULES_PAGE_SIZE}`,
    what,
  );
  if (!read.ok) return [];
  const fail = (reason: string) => {
    ctx.options.onLookupFailure(what, reason);
    return [];
  };
  if (!Array.isArray(read.value)) {
    return fail("malformed response: not a list of rules");
  }
  if (read.value.length >= RULES_PAGE_SIZE) {
    return fail(
      `${read.value.length} or more rules; only the first ${RULES_PAGE_SIZE} ` +
        "were read",
    );
  }
  const required = new Set<string>();
  for (const rule of read.value) {
    if (!isRecord(rule)) return fail("malformed response: a rule is not one");
    if (rule["type"] !== "required_status_checks") continue;
    const parameters = rule["parameters"];
    const checks = isRecord(parameters)
      ? parameters["required_status_checks"]
      : undefined;
    if (!Array.isArray(checks)) {
      return fail("malformed response: missing `required_status_checks`");
    }
    for (const check of checks) {
      if (!isRecord(check) || typeof check["context"] !== "string") {
        return fail(
          "malformed response: a `required_status_checks` entry without `context`",
        );
      }
      required.add(check["context"]);
    }
  }

  const out: AppliedSettingDifference[] = [];
  for (const context of required) {
    const jobs = manual.get(context);
    if (jobs === undefined || automated.has(context)) continue;
    out.push({
      setting: `required-check:${context}`,
      detail: `\`${branch}\` requires the check \`${context}\`, which only ` +
        `the manual-only ${[...jobs].sort().join(", ")} reports, so pull ` +
        "requests cannot complete until someone dispatches it",
    });
  }
  return out;
}

/** Does one command line of `script` run `gh pr merge` with `--auto`? */
function usesAutoMerge(script: string): boolean {
  // Join backslash-continued lines, then judge line by line.
  const joined = script.replaceAll("\r\n", "\n").replaceAll("\\\n", " ");
  return joined.split("\n").some((raw) => {
    const line = raw.trim().split(/\s+/).join(" ");
    if (line.startsWith("#")) return false;
    const at = line.indexOf("gh pr merge ");
    if (at < 0) return false;
    return line.slice(at).split(" ").some((word) =>
      word === "--auto" || word.startsWith("--auto=true") ||
      word.startsWith("--auto;") || word.startsWith("--auto)") ||
      word.startsWith('--auto"') || word.startsWith("--auto'")
    );
  });
}

/** Every `run:` text of a workflow's jobs or a composite action's steps. */
function runScripts(parsed: unknown): string[] {
  const holders: unknown[] = jobsOf(parsed).map(([, job]) => job);
  if (isRecord(parsed)) holders.push(parsed["runs"]);
  return holders.flatMap((holder) => {
    const steps = isRecord(holder) ? holder["steps"] : undefined;
    if (!Array.isArray(steps)) return [];
    return steps.flatMap((step) =>
      isRecord(step) && typeof step["run"] === "string" ? [step["run"]] : []
    );
  });
}

/** Workflows that enable auto-merge on a repository that does not allow it. */
async function compareAutoMerge(
  ctx: Context,
  files: readonly WorkflowFile[],
): Promise<AppliedSettingDifference[]> {
  const paths = files
    .filter((f) => runScripts(f.parsed).some(usesAutoMerge))
    .map((f) => f.path)
    .sort();
  if (paths.length === 0) return [];

  const what = "repos (allow_auto_merge)";
  const read = await readApplied(ctx, `repos/${ctx.repo}`, what);
  if (!read.ok) return [];
  const allowed = isRecord(read.value)
    ? read.value["allow_auto_merge"]
    : undefined;
  if (typeof allowed !== "boolean") {
    ctx.options.onLookupFailure(
      what,
      "response carried no boolean `allow_auto_merge` field " +
        "(GitHub omits it without push access)",
    );
    return [];
  }
  if (allowed) return [];
  return [{
    setting: "allow_auto_merge",
    detail: `auto-merge is not allowed on the repository, but ` +
      `${paths.map((p) => `\`${p}\``).join(", ")} runs \`gh pr merge --auto\``,
  }];
}

/**
 * Compare the declared workflows with the applied Environment, automation,
 * branch-rule and auto-merge settings. Results are sorted.
 */
export async function compareAppliedSettings(
  repo: string,
  files: readonly WorkflowFile[],
  gh: GhCommandFn,
  opts: CompareAppliedSettingsOptions,
): Promise<AppliedSettingDifference[]> {
  const ctx: Context = { repo, gh, options: opts };
  const workflows: Workflow[] = files
    .filter((file) => file.kind === "workflow")
    .map((file) => ({
      file,
      mode: workflowRunMode(file.parsed),
      jobs: jobsOf(file.parsed),
    }));
  // Composite actions alone run nothing, so nothing is read.
  if (workflows.length === 0) return [];

  const differences = [
    ...await compareEnvironments(ctx, workflows),
    ...await compareWorkflowStates(ctx, workflows),
    ...await compareRequiredChecks(ctx, workflows),
    ...await compareAutoMerge(ctx, files),
  ];
  return differences.sort((a, b) =>
    a.setting.localeCompare(b.setting) || a.detail.localeCompare(b.detail)
  );
}
