/**
 * Native pre-filer for the github-actions-audit template: is CI/CD unattended
 * and least-privilege (Issue #6567)?
 *
 * One finding per (workflow file, capability), each listing every offending
 * job, with id `BP-UNATTENDED-<CAPABILITY>-<path slug>`. Only concrete
 * evidence in the YAML makes an item; anything undecidable makes none.
 * Environment reviewers are an applied setting and are judged elsewhere.
 *
 * Pure: reads only the parsed and raw `WorkflowFile`s. Never throws.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { isRecord } from "./artifact_upload_scanner.ts";
import {
  expressionTexts,
  isDeployJob,
  jobKeyLine,
  slugify,
  workflowBasename,
} from "./deploy_secret_environment_scanner.ts";
import { commandIndex, shellCommands } from "./shell_command_words.ts";
import { humanWaiverAdvice } from "./suppression_comments.ts";
import { classifyWorkflow } from "./workflow_classifier.ts";
import {
  isRecoveryOrDiagnostic,
  type WorkflowRunMode,
  workflowRunMode,
} from "./workflow_run_mode.ts";
import { dispatchReferences } from "./workflow_dispatch_targets.ts";
import { selectLiveSteps, type WorkflowFile } from "./workflow_scan_common.ts";

export const UNATTENDED_FINDING_PREFIX = "BP-UNATTENDED-";

export type UnattendedCapability =
  | "TRIGGER"
  | "APPROVAL"
  | "RIGHTS"
  | "SEPARATION"
  | "CREDENTIALS";

/** One reported problem inside a file. */
export interface UnattendedWorkflowItem {
  capability: UnattendedCapability;
  /** The job; undefined for workflow-level and composite-action items. */
  job?: string;
  /** Best-effort 1-based line; 1 when unknown. */
  line: number;
  detail: string;
}

/** One finding for one (file, capability) pair. */
export interface UnattendedWorkflowFinding {
  findingId: string;
  capability: UnattendedCapability;
  workflowPath: string;
  items: readonly UnattendedWorkflowItem[];
  severity: "medium";
  title: string;
  file: string;
  /** Line of the first item. */
  lines: number;
  whyItMatters: string;
  suggestedFix: string;
  evidence: string;
}

export interface ScanUnattendedOptions {
  /**
   * Are `files` all of the repository's workflows and actions? The trigger
   * rule needs to see sibling automation, so it runs only when true.
   */
  wholeRepository: boolean;
  /** Stable ids suppressed by prior triage. */
  suppressedIds?: Iterable<string>;
  /** Stable ids already open as findings. */
  knownOpenFindingIds?: Iterable<string>;
}

/** Actions that stop a run until a person approves (lower-case, no ref). */
const APPROVAL_ACTIONS: ReadonlySet<string> = new Set([
  "trstringer/manual-approval",
]);

/** Actions that never write to GitHub; checkout is judged separately. */
const NON_WRITING_ACTIONS: ReadonlySet<string> = new Set([
  "actions/cache",
  "actions/cache/restore",
  "actions/cache/save",
  "actions/upload-artifact",
  "actions/download-artifact",
  "denoland/setup-deno",
  "dtolnay/rust-toolchain",
  "swatinem/rust-cache",
]);

/** Test signatures that execute repository code. */
const REPOSITORY_TESTS: ReadonlySet<string> = new Set([
  "deno test",
  "cargo test",
  "npm test",
  "pytest",
]);

const APP_TOKEN_ACTION = "actions/create-github-app-token";
const PULL_REQUEST_ACTION = "peter-evans/create-pull-request";
const STORED_SECRET_NAME = /TOKEN|PAT|KEY|PUSH|CRED|PASSWORD|SECRET/i;
const SECRET_OPERAND = /^secrets\.([A-Za-z_][A-Za-z0-9_]*)$/i;

/** A list of steps' record entries; empty for any other shape. */
function stepRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** `--dry-run` or `--dry-run=<mode>`, except the modes that really run. */
function isDryRunFlag(word: string): boolean {
  if (word === "--dry-run") return true;
  return word.startsWith("--dry-run=") &&
    word !== "--dry-run=false" && word !== "--dry-run=none";
}

/**
 * A `run:` body reduced to the commands it names: comments, `echo`/`printf`
 * commands, dry runs and quoted literals are gone. A quoted `$(…)` is kept.
 */
function commandText(run: string): string {
  const lines: string[] = [];
  for (const { words } of shellCommands(run)) {
    const command = words[commandIndex(words)];
    if (command === "echo" || command === "printf") continue;
    if (words.some(isDryRunFlag)) continue;
    lines.push(
      words.map((w) =>
        (w.includes('"') || w.includes("'")) && !w.includes("$(") ? "''" : w
      ).join(" "),
    );
  }
  return lines.join("\n");
}

/** The steps with each `run:` reduced by {@link commandText}. */
function commandSteps(value: unknown): Record<string, unknown>[] {
  return stepRecords(value).map((step) =>
    typeof step["run"] === "string"
      ? { ...step, run: commandText(step["run"]) }
      : step
  );
}

/** The step's action, lower-cased with the ref stripped ("" when none). */
function actionName(step: Record<string, unknown>): string {
  const uses = step["uses"];
  if (typeof uses !== "string") return "";
  const at = uses.indexOf("@");
  return (at >= 0 ? uses.slice(0, at) : uses).trim().toLowerCase();
}

/** Every string value under `value`. */
function strings(value: unknown, into: string[] = [], depth = 0): string[] {
  if (typeof value === "string") into.push(value);
  else if (depth < 20 && value !== null && typeof value === "object") {
    for (const child of Object.values(value)) strings(child, into, depth + 1);
  }
  return into;
}

const tick = (names: readonly string[]) =>
  names.map((n) => `\`${n}\``).join(", ");

export function unattendedFindingId(
  capability: UnattendedCapability,
  path: string,
): string {
  const relative = path.startsWith(".github/")
    ? path.slice(".github/".length)
    : path;
  return `${UNATTENDED_FINDING_PREFIX}${capability}-${slugify(relative)}`;
}

export function unattendedItemId(
  path: string,
  capability: UnattendedCapability,
  item: { job?: string },
): string {
  return `${unattendedFindingId(capability, path)}-${
    slugify(item.job ?? "workflow")
  }`;
}

/** 1-based line of the first line matching a top-level key; 1 when unknown. */
function topLevelLine(lines: readonly string[], key: RegExp): number {
  const index = lines.findIndex((line) => key.test(line));
  return index < 0 ? 1 : index + 1;
}

// ------------------------------------------------------------------ TRIGGER

/** The local workflow or action files a `uses:` value names. */
function localTargets(uses: unknown): string[] {
  if (typeof uses !== "string" || !uses.startsWith("./")) return [];
  const path = uses.slice(2);
  // `./` itself is the repository's own root action.
  if (path === "") return ["action.yml", "action.yaml"];
  if (path.startsWith(".github/workflows/")) return [path];
  const dir = path.endsWith("/") ? path.slice(0, -1) : path;
  return [`${dir}/action.yml`, `${dir}/action.yaml`];
}

/**
 * The job and composite-action bodies a workflow runs, following its local
 * reusable workflows and composite actions.
 */
function reachableBodies(
  file: WorkflowFile,
  byPath: ReadonlyMap<string, WorkflowFile>,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const visited = new Set<string>();
  const queue: WorkflowFile[] = [file];
  const follow = (uses: unknown) => {
    for (const path of localTargets(uses)) {
      const target = byPath.get(path);
      if (target) queue.push(target);
    }
  };
  // The queue grows while it is walked; `visited` stops cycles.
  for (const next of queue) {
    if (visited.has(next.path) || !isRecord(next.parsed)) continue;
    visited.add(next.path);
    const { jobs, runs } = next.parsed;
    const bodies: unknown[] = next.kind === "composite-action"
      ? [isRecord(runs) ? { steps: runs["steps"] } : null]
      : isRecord(jobs)
      ? Object.values(jobs)
      : [];
    for (const body of bodies) {
      if (!isRecord(body)) continue;
      out.push(body);
      follow(body["uses"]);
      for (const step of stepRecords(body["steps"])) follow(step["uses"]);
    }
  }
  return out;
}

/** What routine work a workflow does, wherever in its local files. */
function routineSignatures(
  file: WorkflowFile,
  byPath: ReadonlyMap<string, WorkflowFile>,
): string[] {
  const deploys = new Set<string>();
  const tests = new Set<string>();
  let deployJob = false;
  let proposes = false;
  for (const body of reachableBodies(file, byPath)) {
    const steps = commandSteps(body["steps"]);
    const deploying = isDeployJob({ ...body, steps });
    deployJob ||= deploying;
    // The classifier's deploy signatures also match read-only use.
    for (
      const label of classifyWorkflow({ jobs: { body: { steps } } }).evidence
    ) {
      if (!label.startsWith("deploy ")) tests.add(label);
      else if (deploying) deploys.add(label);
    }
    for (const step of steps) {
      proposes ||= actionName(step) === PULL_REQUEST_ACTION ||
        (typeof step["run"] === "string" &&
          /\bgh\s+pr\s+create\b/.test(step["run"]));
    }
  }
  const signatures = [...deploys, ...tests];
  if (deployJob && deploys.size === 0) signatures.push("deploy job");
  if (proposes) signatures.push("pull request proposal");
  return signatures;
}

/** Whether `gh workflow run <selector>` would start this workflow. */
function isSelected(file: WorkflowFile, selector: string): boolean {
  if (/\.ya?ml$/i.test(selector)) {
    return workflowBasename(file.path) === workflowBasename(selector);
  }
  const name = isRecord(file.parsed) ? file.parsed["name"] : undefined;
  return typeof name === "string" &&
    name.toLowerCase() === selector.toLowerCase();
}

/** The workflows automation starts by dispatch. */
export interface AutomationDispatches {
  /** Paths automation starts by dispatch, directly or through another. */
  dispatched: ReadonlySet<string>;
  /** Automation dispatches a target the YAML does not name. */
  unresolved: boolean;
}

/**
 * The one answer to "does automation start this workflow?", read by the
 * trigger and approval rules and by the applied-settings comparison. `files`
 * must be the whole repository.
 */
export function automationDispatches(
  files: readonly WorkflowFile[],
): AutomationDispatches {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const workflows = files.filter((f) => f.kind === "workflow");
  const started = new Set(
    workflows.filter((f) => workflowRunMode(f.parsed) === "automated"),
  );
  const dispatched = new Set<string>();
  let unresolved = false;
  // A set visits what is added while it is walked, and adds each file once.
  for (const file of started) {
    for (const body of reachableBodies(file, byPath)) {
      const found = dispatchReferences(body["steps"]);
      unresolved ||= found.unresolved;
      for (const selector of found.targets) {
        for (const target of workflows) {
          if (!isSelected(target, selector)) continue;
          dispatched.add(target.path);
          started.add(target);
        }
      }
    }
  }
  return { dispatched, unresolved };
}

/** The run mode, counting a dispatch by automation as automation. */
export function effectiveRunMode(
  file: WorkflowFile,
  dispatched: ReadonlySet<string>,
): WorkflowRunMode {
  return dispatched.has(file.path) ? "automated" : workflowRunMode(file.parsed);
}

/** What runs without anybody pressing a button. */
interface Automation extends AutomationDispatches {
  /** Routine work done by automated and dispatched workflows. */
  signatures: ReadonlySet<string>;
}

function automationOf(
  files: readonly WorkflowFile[],
  byPath: ReadonlyMap<string, WorkflowFile>,
): Automation {
  const dispatches = automationDispatches(files);
  const automated = files.filter((f) =>
    f.kind === "workflow" &&
    effectiveRunMode(f, dispatches.dispatched) === "automated"
  );
  return {
    ...dispatches,
    signatures: new Set(
      automated.flatMap((f) => routineSignatures(f, byPath)),
    ),
  };
}

function triggerItems(
  file: WorkflowFile,
  lines: readonly string[],
  byPath: ReadonlyMap<string, WorkflowFile>,
  automation: Automation,
): UnattendedWorkflowItem[] {
  if (effectiveRunMode(file, automation.dispatched) !== "manual-only") {
    return [];
  }
  if (isRecoveryOrDiagnostic(file)) return [];
  const signatures = routineSignatures(file, byPath);
  // No signature: purpose unknown. All automated elsewhere: optional route.
  if (signatures.every((s) => automation.signatures.has(s))) return [];
  return [{
    capability: "TRIGGER",
    line: topLevelLine(lines, /^['"]?on['"]?\s*:/),
    detail: "the workflow starts only by hand (`workflow_dispatch`) yet does " +
      `routine work: ${signatures.join(", ")}`,
  }];
}

// ------------------------------------------------------------------- RIGHTS

/** The job's permissions block, falling back to the workflow's. */
function effectivePermissions(
  parsed: Record<string, unknown>,
  job: Record<string, unknown>,
): { value: unknown; inherited: boolean } {
  return "permissions" in job
    ? { value: job["permissions"], inherited: false }
    : { value: parsed["permissions"], inherited: true };
}

function writeScopes(permissions: unknown): string[] {
  if (!isRecord(permissions)) return [];
  return Object.entries(permissions)
    .filter(([, level]) => level === "write")
    .map(([scope]) => scope);
}

function stepCannotWrite(step: Record<string, unknown>): boolean {
  if (!("uses" in step)) return true;
  const name = actionName(step);
  if (name === "actions/checkout") {
    const inputs = step["with"];
    const persist = isRecord(inputs)
      ? inputs["persist-credentials"]
      : undefined;
    return persist === false || persist === "false";
  }
  return NON_WRITING_ACTIONS.has(name) || name.startsWith("actions/setup-");
}

/** Could any expression here hand the job token to a step? */
function referencesToken(value: unknown): boolean {
  const text = strings(value).join("\n").toLowerCase().split(/\s+/).join("");
  return [
    "github.token",
    "github[",
    "secrets.github_token",
    "secrets[",
    "tojson(secrets)",
    "tojson(github)",
  ].some((needle) => text.includes(needle));
}

function rightsDetail(
  parsed: Record<string, unknown>,
  name: string,
  job: Record<string, unknown>,
): string | undefined {
  if (typeof job["uses"] === "string" || !Array.isArray(job["steps"])) return;
  const { value, inherited } = effectivePermissions(parsed, job);
  // `id-token` can be redeemed by any `run:` step through its environment.
  const scopes = writeScopes(value).filter((s) => s !== "id-token");
  if (scopes.length === 0 || job["steps"].length === 0) return;
  const usable = !job["steps"].every((s) => isRecord(s) && stepCannotWrite(s));
  if (usable || referencesToken([job, parsed["env"]])) return;
  return `job \`${name}\` holds write scopes no step can use: ` +
    `${tick(scopes)} (${
      inherited ? "inherited from the workflow" : "declared on the job"
    })`;
}

// ------------------------------------------------------------ SECRET VALUES

/**
 * Secret names whose VALUE an expression under `value` can pass on: a compared,
 * negated or `&&`-left-hand secret is only a presence test. Sorted.
 */
function secretValueNames(value: unknown): string[] {
  const names = new Set<string>();
  for (const expression of strings(value).flatMap(expressionTexts)) {
    for (const m of expression.matchAll(/\bsecrets\.([A-Za-z_]\w*)/g)) {
      const end = m.index + m[0].length;
      // Fixed windows keep this linear.
      const before = expression.slice(Math.max(0, m.index - 20), m.index);
      const after = expression.slice(end, end + 20).trimStart();
      if (/(?:[!=]=|!)$/.test(before.trimEnd())) continue;
      if (/^(?:[!=]=|&&)/.test(after)) continue;
      const name = m[1] as string;
      if (name.toUpperCase() !== "GITHUB_TOKEN") names.add(name);
    }
    if (
      /\btoJSON\(\s{0,10}secrets\s{0,10}\)/i.test(expression) ||
      /\bsecrets\s{0,10}\[/.test(expression)
    ) {
      names.add("toJSON(secrets)");
    }
  }
  return [...names].sort();
}

// --------------------------------------------------------------- SEPARATION

function separationDetail(
  parsed: Record<string, unknown>,
  name: string,
  job: Record<string, unknown>,
): string | undefined {
  // Steps only: naming the production environment is not publishing.
  const steps = commandSteps(job["steps"]);
  if (!isDeployJob({ steps })) return;
  const tests = classifyWorkflow({ jobs: { job: { steps } } }).evidence
    .map((e) => e.slice(e.indexOf(": ") + 2))
    .filter((label) => REPOSITORY_TESTS.has(label));
  if (tests.length === 0) return;
  const { value } = effectivePermissions(parsed, job);
  const held = writeScopes(value).map((s) => `\`${s}: write\``);
  if (value === "write-all") held.push("`write-all`");
  const secrets = secretValueNames([job, parsed["env"]]);
  if (secrets.length > 0) held.push(`secrets ${tick(secrets)}`);
  if (held.length === 0) return;
  return `job \`${name}\` runs repository tests (${tests.join(", ")}) and ` +
    `publishes or deploys while holding ${held.join(", ")}`;
}

// -------------------------------------------------------------- CREDENTIALS

/**
 * The operands of a plain `a || b` expression. Empty when it contains `&&`.
 * Quoted text and brackets are not split (single linear pass).
 */
function orOperands(expression: string): string[] {
  const out: string[] = [];
  let quoted = false;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expression.length; i++) {
    const c = expression[i];
    if (c === "'") quoted = !quoted;
    if (quoted) continue;
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (c === "&" && expression[i + 1] === "&") return [];
    else if (c === "|" && expression[i + 1] === "|" && depth === 0) {
      out.push(expression.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  out.push(expression.slice(start).trim());
  return out;
}

/** The secret name when the operand is a stored secret that looks privileged. */
function credentialSecret(operand: string): string | undefined {
  const name = SECRET_OPERAND.exec(operand)?.[1];
  return name !== undefined && STORED_SECRET_NAME.test(name) ? name : undefined;
}

function isCredential(operand: string): boolean {
  const parts = operand.toLowerCase().split(".");
  return operand.toLowerCase() === "github.token" ||
    credentialSecret(operand) !== undefined ||
    (parts.length === 4 && parts[0] === "steps" && parts[2] === "outputs" &&
      (parts[3] as string).includes("token"));
}

/** Stored secrets that a `||` chain falls back to after another credential. */
function privilegedFallbacks(value: unknown): string[] {
  const names = new Set<string>();
  for (const text of strings(value)) {
    for (const expression of expressionTexts(text)) {
      let credentialSeen = false;
      for (const operand of orOperands(expression)) {
        const name = credentialSecret(operand);
        if (
          credentialSeen && name !== undefined &&
          name.toUpperCase() !== "GITHUB_TOKEN"
        ) {
          names.add(name);
        }
        credentialSeen ||= isCredential(operand);
      }
    }
  }
  return [...names].sort();
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null ||
    (typeof value === "string" && value.trim() === "");
}

/** Credential problems in a job or composite body; `subject` names it. */
function credentialDetails(
  subject: string,
  body: Record<string, unknown>,
): string[] {
  const out: string[] = [];
  for (const step of stepRecords(body["steps"])) {
    if (actionName(step) !== APP_TOKEN_ACTION) continue;
    const inputs = isRecord(step["with"]) ? step["with"] : {};
    const mints = `${subject} mints a GitHub App token with`;
    if (!isBlank(inputs["owner"]) && isBlank(inputs["repositories"])) {
      out.push(
        `${mints} \`owner\` and no \`repositories\` (every repository of the ` +
          "installation)",
      );
    }
    if (!Object.keys(inputs).some((k) => k.startsWith("permission-"))) {
      out.push(
        `${mints} no \`permission-*\` input (it inherits every permission ` +
          "the App holds)",
      );
    }
  }
  for (const name of privilegedFallbacks(body)) {
    out.push(
      `${subject} falls back to the stored secret \`${name}\` when an ` +
        "earlier credential is empty",
    );
  }
  return out;
}

// -------------------------------------------------------- SHARED CREDENTIAL

/** `secrets.ACTIONS_PUSH` exactly, never `ACTIONS_PUSH_APP_*`. */
const SHARED_PUSH_SECRET =
  /(?<![A-Za-z0-9_.])secrets\.ACTIONS_PUSH(?![A-Za-z0-9_])/i;

/**
 * Paths of workflow files that read the organisation-wide `ACTIONS_PUSH` PAT.
 * Reported, not filed: the canonical templates still use it until an App token
 * is selected (`docs/GITHUB-APP-IDENTITY.md`). Sorted.
 */
export function sharedCredentialPaths(
  files: readonly WorkflowFile[],
): string[] {
  return files
    .filter((file) =>
      file.kind === "workflow" &&
      strings(file.parsed).some((text) =>
        expressionTexts(text).some((e) => SHARED_PUSH_SECRET.test(e))
      )
    )
    .map((file) => file.path)
    .sort();
}

// ----------------------------------------------------------------- APPROVAL

/** The manual-approval action a job's steps use, if any. */
function approvalAction(job: unknown): string | undefined {
  return stepRecords(isRecord(job) ? job["steps"] : undefined).map(actionName)
    .find((n) => APPROVAL_ACTIONS.has(n));
}

// --------------------------------------------------------------------- scan

function workflowItems(
  file: WorkflowFile,
  parsed: Record<string, unknown>,
  jobs: Record<string, unknown>,
  lines: readonly string[],
  mode: WorkflowRunMode,
): UnattendedWorkflowItem[] {
  const items: UnattendedWorkflowItem[] = [];
  const approvalMatters = (mode === "automated" || mode === "reusable-only") &&
    !isRecoveryOrDiagnostic(file);

  const envSecrets = secretValueNames(parsed["env"]);
  if (envSecrets.length > 0) {
    items.push({
      capability: "CREDENTIALS",
      line: topLevelLine(lines, /^env\s*:/),
      detail: `the workflow-level \`env\` hands ${tick(envSecrets)} to every ` +
        "job",
    });
  }

  for (const [name, job] of Object.entries(jobs)) {
    if (!isRecord(job)) continue;
    const line = jobKeyLine(lines, name);
    const add = (capability: UnattendedCapability, detail?: string) => {
      if (detail) items.push({ capability, job: name, line, detail });
    };
    if (approvalMatters) {
      const approval = approvalAction(job);
      if (approval) {
        add(
          "APPROVAL",
          `job \`${name}\` waits for a manual approval (\`${approval}\`)`,
        );
      }
    }
    add("RIGHTS", rightsDetail(parsed, name, job));
    add("SEPARATION", separationDetail(parsed, name, job));
    for (const detail of credentialDetails(`job \`${name}\``, job)) {
      add("CREDENTIALS", detail);
    }
  }
  return items;
}

const ADVICE: Readonly<
  Record<UnattendedCapability, { title: string; why: string; fix: string }>
> = {
  TRIGGER: {
    title: "Routine work runs only by hand",
    why: "Routine CI/CD that waits for someone to press a button stalls an " +
      "unattended repository.",
    fix: "Add the event or schedule that should start it, and keep " +
      "`workflow_dispatch` as an optional extra.",
  },
  APPROVAL: {
    title: "Automation waits for a manual approval",
    why: "A run that waits for a person is not unattended.",
    fix: "Remove the manual-approval step and let the existing automated " +
      "checks decide.",
  },
  RIGHTS: {
    title: "Write permissions no step can use",
    why: "An unused write scope only widens what a compromised step could do.",
    fix: "Lower each named scope to `read`, or remove it, declaring " +
      "`permissions:` on the job that needs each scope.",
  },
  SEPARATION: {
    title: "Tests run in the job that publishes",
    why: "Test code, and its dependencies, run with the publishing authority.",
    fix: "Run the tests in their own job with read-only permissions and no " +
      "secrets, and make the publishing job `needs:` it.",
  },
  CREDENTIALS: {
    title: "Unbounded credential",
    why: "A credential broader than the job needs turns one compromised step " +
      "into a compromise of much more.",
    fix: "Name `repositories` and `permission-*` on App tokens, fall back " +
      "only to the job's `GITHUB_TOKEN`, and set secrets on the step that " +
      "uses them.",
  },
};

const KEEP = "Keep required checks, rulesets, deployment boundaries and " +
  "release quarantine, and add no approval step.";

function buildFinding(
  file: WorkflowFile,
  capability: UnattendedCapability,
  findingId: string,
  items: readonly UnattendedWorkflowItem[],
): UnattendedWorkflowFinding {
  const { title, why, fix } = ADVICE[capability];
  const list = items.map((i) => `- line ${i.line}: ${i.detail}`).join("\n");
  const waiver = humanWaiverAdvice(
    findingId,
    "an item is intentional and safe",
    "on or directly above the cited line",
  );
  return {
    findingId,
    capability,
    workflowPath: file.path,
    items,
    severity: "medium",
    title: `🟠 ${title} (\`${file.path}\`)`,
    file: file.path,
    lines: items[0]?.line ?? 1,
    whyItMatters: `${why}\n\n${list}`,
    suggestedFix: `${fix} ${KEEP}\n\n${waiver}`,
    evidence: items.map((i) => `\`${file.path}\`:${i.line} — ${i.detail}`)
      .join("\n"),
  };
}

/**
 * Scan workflows and composite actions. `unchecked` lists the files whose
 * shape could not be read. `undecidedTriggers` and `undecidedApprovals` name
 * the manual workflows that an unnamed automated dispatch might start, whose
 * trigger or manual-approval verdict is unknown. None is ever a clean pass or
 * a finding.
 */
export function scanUnattendedWorkflows(
  files: readonly WorkflowFile[],
  opts: ScanUnattendedOptions,
): {
  findings: UnattendedWorkflowFinding[];
  unchecked: string[];
  undecidedTriggers: string[];
  undecidedApprovals: string[];
} {
  const suppressed = new Set(opts.suppressedIds ?? []);
  const knownOpen = new Set(opts.knownOpenFindingIds ?? []);
  const findings: UnattendedWorkflowFinding[] = [];
  const unchecked: string[] = [];
  const byPath = new Map(files.map((f) => [f.path, f]));
  const automation = automationOf(opts.wholeRepository ? files : [], byPath);
  const undecidedTriggers: string[] = [];
  const undecidedApprovals: string[] = [];

  for (const file of files) {
    const parsed = file.parsed;
    if (!isRecord(parsed)) {
      unchecked.push(file.path);
      continue;
    }
    const lines = file.rawText.split("\n");
    let items: UnattendedWorkflowItem[] = [];
    if (file.kind === "composite-action") {
      const runs = parsed["runs"];
      if (isRecord(runs)) {
        const line = topLevelLine(lines, /^runs\s*:/);
        items = credentialDetails("the composite action", {
          steps: runs["steps"],
        }).map((detail) => ({ capability: "CREDENTIALS", line, detail }));
      }
    } else {
      const jobs = parsed["jobs"];
      if (!isRecord(jobs)) {
        unchecked.push(file.path);
        continue;
      }
      const mode = effectiveRunMode(file, automation.dispatched);
      items = workflowItems(file, parsed, jobs, lines, mode);
      if (
        automation.unresolved && mode === "manual-only" &&
        !isRecoveryOrDiagnostic(file) &&
        Object.values(jobs).some(approvalAction)
      ) {
        undecidedApprovals.push(file.path);
      }
      if (opts.wholeRepository) {
        const manual = triggerItems(file, lines, byPath, automation);
        if (!automation.unresolved) items.push(...manual);
        else if (manual.length > 0) undecidedTriggers.push(file.path);
      }
    }

    for (const capability of new Set(items.map((i) => i.capability))) {
      const findingId = unattendedFindingId(capability, file.path);
      const own = items.filter((i) => i.capability === capability).sort((
        a,
        b,
      ) => a.line - b.line || (a.job ?? "").localeCompare(b.job ?? ""));
      const live = selectLiveSteps(own, {
        file,
        findingId,
        stepId: (i) => unattendedItemId(file.path, capability, i),
        suppressedIds: suppressed,
        knownOpenIds: knownOpen,
      });
      if (live.length === 0) continue;
      findings.push(buildFinding(file, capability, findingId, live));
    }
  }

  findings.sort((a, b) => a.findingId.localeCompare(b.findingId));
  unchecked.sort();
  undecidedTriggers.sort();
  undecidedApprovals.sort();
  return { findings, unchecked, undecidedTriggers, undecidedApprovals };
}
