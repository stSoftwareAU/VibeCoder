/**
 * Structural invariants of the fix-aware dependency audit (Issue #5717):
 * `.github/workflows/advisory-qualification.yml` (the PR qualification, called
 * by `quality.yml` under `gate`) and `.github/workflows/dependency-audit.yml`
 * (scheduled detection and tracking).
 *
 * Pure helpers over the parsed YAML (no I/O). Each returns a list of
 * violation messages; an empty list means the invariant holds.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { readOnBlock } from "./workflow_trigger_scanner.ts";
import {
  commandIndex,
  reachableCommands,
  removeQuotes,
} from "./shell_command_words.ts";
import { parseArgs } from "./command_args.ts";

// deno-lint-ignore no-explicit-any
type Workflow = any;

/** The two lockfile inventories the PR qualification must cover. */
export const REQUIRED_INVENTORIES = ["worker/deno", "container/deno-seed"];

/** Trigger names under `on:` (the YAML `on` key may parse as a boolean). */
function triggers(workflow: Workflow): Record<string, unknown> {
  const on = workflow && typeof workflow === "object"
    ? readOnBlock(workflow as Record<string, unknown>)
    : undefined;
  return on && typeof on === "object" ? on as Record<string, unknown> : {};
}

// deno-lint-ignore no-explicit-any
function stepRuns(job: any): string[] {
  const steps: unknown[] = Array.isArray(job?.steps) ? job.steps : [];
  return steps.map((s) =>
    typeof (s as { run?: unknown })?.run === "string"
      ? (s as { run: string }).run
      : ""
  );
}

/** The reusable workflow quality.yml must call for the qualification. */
export const QUALIFICATION_WORKFLOW_USES =
  "./.github/workflows/advisory-qualification.yml";

/**
 * (a) quality.yml wires the qualification under the one required check:
 * its `pull_request` trigger carries no `paths` filter (so every PR is
 * qualified, unchanged lockfiles included), the `advisory-qualification` job
 * calls the reusable workflow, and `gate` lists it in `needs`.
 */
export function checkQualityWiring(quality: Workflow): string[] {
  const out: string[] = [];
  const all = triggers(quality);
  const t = all["pull_request"] as Record<string, unknown> | null | undefined;
  if (!("pull_request" in all)) {
    out.push("quality.yml must trigger on pull_request");
  } else if (
    t && typeof t === "object" && ("paths" in t || "paths-ignore" in t)
  ) {
    out.push("quality.yml pull_request must not carry a paths filter");
  }
  const call = quality?.jobs?.["advisory-qualification"];
  if (!call) {
    out.push("quality.yml advisory-qualification job is missing");
  } else if (call.uses !== QUALIFICATION_WORKFLOW_USES) {
    out.push(
      `quality.yml advisory-qualification must use ${QUALIFICATION_WORKFLOW_USES}`,
    );
  }
  const needs = quality?.jobs?.gate?.needs;
  const list: unknown[] = Array.isArray(needs)
    ? needs
    : typeof needs === "string"
    ? [needs]
    : [];
  if (!list.includes("advisory-qualification")) {
    out.push("quality.yml gate must need advisory-qualification");
  }
  return out;
}

/** (h) The called workflow is `workflow_call`-only: no trigger of its own. */
export function checkQualificationTriggers(workflow: Workflow): string[] {
  const names = Object.keys(triggers(workflow));
  const out: string[] = [];
  if (!names.includes("workflow_call")) {
    out.push("advisory-qualification.yml must be on: workflow_call");
  }
  for (const name of names) {
    if (name !== "workflow_call") {
      out.push(`advisory-qualification.yml must not trigger on ${name}`);
    }
  }
  return out;
}

/** (g) advisory-qualification.yml's job runs only on non-draft pull_request. */
export function checkQualificationPrOnly(workflow: Workflow): string[] {
  const job = workflow?.jobs?.["advisory-qualification"];
  if (!job) return ["advisory-qualification job is missing"];
  const cond = String(job.if ?? "");
  const out: string[] = [];
  if (!cond.includes("github.event_name == 'pull_request'")) {
    out.push("advisory-qualification must run only on pull_request");
  }
  for (const other of ["push", "schedule", "workflow_dispatch"]) {
    if (cond.includes(other)) {
      out.push(`advisory-qualification must not run on ${other}`);
    }
  }
  if (cond.includes("!=")) {
    out.push("advisory-qualification must not use a negated event condition");
  }
  return out;
}

/** (b) The qualification matrix lists both inventories; permissions read-only. */
export function checkQualificationJob(workflow: Workflow): string[] {
  const job = workflow?.jobs?.["advisory-qualification"];
  if (!job) return ["advisory-qualification job is missing"];
  const out: string[] = [];
  const inventories = job.strategy?.matrix?.inventory;
  for (const inv of REQUIRED_INVENTORIES) {
    if (!Array.isArray(inventories) || !inventories.includes(inv)) {
      out.push(`advisory-qualification matrix is missing inventory ${inv}`);
    }
  }
  const perms = job.permissions;
  if (!perms || typeof perms !== "object") {
    out.push("advisory-qualification must declare explicit permissions");
  } else {
    for (const [scope, level] of Object.entries(perms)) {
      if (level === "write" || (scope !== "contents" && level !== "none")) {
        out.push(`advisory-qualification has a non-read scope: ${scope}`);
      }
    }
    if (perms.contents !== "read") {
      out.push("advisory-qualification must have contents: read");
    }
  }
  // (c) runs advisory-qualify with --base-lock under the base checkout path.
  const run = stepRuns(job).find((r) => r.includes("advisory-qualify"));
  if (!run) {
    out.push("advisory-qualification does not run advisory-qualify");
  } else if (!/--base-lock\s+"?base\//.test(run)) {
    out.push("advisory-qualify --base-lock must be under the base/ checkout");
  } else if (!/--config\s+"?base\//.test(run)) {
    // A PR's own edit to the minimum age must not decide its qualification.
    out.push(
      "advisory-qualify --config must be read from the base/ checkout, not the candidate",
    );
  }
  return out;
}

/** Per-run or per-event values a tracker concurrency group must not use. */
const PER_RUN_CONTEXTS = [
  "github.ref",
  "github.event_name",
  "github.run_id",
  "github.run_number",
  "github.run_attempt",
  "github.sha",
  "github.head_ref",
];

/** (d) advisory-tracking runs only on schedule/dispatch and alone has issues: write. */
export function checkTrackingJob(workflow: Workflow): string[] {
  const jobs = workflow?.jobs ?? {};
  const job = jobs["advisory-tracking"];
  if (!job) return ["advisory-tracking job is missing"];
  const out: string[] = [];
  const cond = String(job.if ?? "");
  if (!cond.includes("schedule") || !cond.includes("workflow_dispatch")) {
    out.push("advisory-tracking must be gated on schedule/workflow_dispatch");
  }
  if (cond.includes("pull_request") || cond.includes("push")) {
    out.push("advisory-tracking must not run for pull_request or push");
  }
  if (/github\.event_name\s*!=|!\s*github\.event_name/.test(cond)) {
    out.push("advisory-tracking must not use a negated event condition");
  }
  if (
    !/github\.ref\s*==\s*format\(\s*'refs\/heads\/\{0\}'\s*,\s*github\.event\.repository\.default_branch\s*\)/
      .test(cond)
  ) {
    out.push(
      "advisory-tracking must guard workflow_dispatch to the default branch ref",
    );
  }
  if (job.permissions?.issues !== "write") {
    out.push("advisory-tracking must have issues: write");
  }
  if (!stepRuns(job).some((r) => r.includes("advisory-track"))) {
    out.push("advisory-tracking does not run advisory-track");
  }
  const invocations = stepRuns(job).flatMap((run) => reachableCommands(run))
    .map(({ words }) => words.map(removeQuotes))
    .filter((words) =>
      words[commandIndex(words)] === "deno" && words.includes("advisory-track")
    );
  const requiredAuthors = [
    "app/github-actions",
    "github-actions[bot]",
    "vibecoderst",
  ];
  if (
    invocations.length === 0 || invocations.some((words) => {
      const parsed = parseArgs(words.slice(words.indexOf("advisory-track")))
        .args["trusted-author"];
      const raw = typeof parsed === "string" ? parsed : "";
      const authors = raw.split(",").map((value) => value.trim().toLowerCase());
      return authors.length !== requiredAuthors.length ||
        requiredAuthors.some((author) => !authors.includes(author));
    })
  ) {
    out.push(
      "advisory-tracking must execute advisory-track with --trusted-author covering exactly Actions and VibeCoderST legacy writers",
    );
  }
  // Only the tracking job and deno-audit's notifier may hold issues: write.
  for (const [name, j] of Object.entries(jobs)) {
    // deno-lint-ignore no-explicit-any
    if ((j as any)?.permissions?.issues === "write") {
      if (name !== "advisory-tracking" && name !== "deno-audit") {
        out.push(`job ${name} must not have issues: write`);
      }
    }
  }
  return out;
}

/** The only workflow-level `cancel-in-progress` expression accepted. */
export const ALLOWED_TOP_LEVEL_CANCEL =
  "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}";

/**
 * (i) advisory-tracking runs one at a time and is never cancelled mid-write,
 * by its own job group or by a workflow-level group (allow-list, fail closed).
 */
export function checkTrackingConcurrency(workflow: Workflow): string[] {
  const job = workflow?.jobs?.["advisory-tracking"];
  if (!job) return ["advisory-tracking job is missing"];
  const out: string[] = [];
  const conc = job.concurrency;
  if (conc === undefined || conc === null || conc === "") {
    out.push(
      "advisory-tracking must declare a job-level concurrency group so tracker runs never write at once",
    );
  } else {
    const group = typeof conc === "string" ? conc : conc.group;
    if (typeof group !== "string" || group.trim() === "") {
      out.push(
        "advisory-tracking concurrency group must be a non-blank string",
      );
    } else {
      const varying = PER_RUN_CONTEXTS.find((c) => group.includes(c));
      if (varying) {
        out.push(
          `advisory-tracking concurrency group must be the same for every tracker run, but references ${varying}`,
        );
      }
    }
    const cancel = typeof conc === "object"
      ? conc["cancel-in-progress"]
      : false;
    if (cancel !== undefined && cancel !== false) {
      out.push(
        "advisory-tracking must not cancel in progress: a cancelled tracker stops partway through its issue writes",
      );
    }
  }
  // Workflow-level cancellation also stops the tracker mid-write, whatever the
  // job-level setting says. GitHub expressions cannot be evaluated here, so
  // only an allow-list passes: absent, literal false, or the one expression
  // that cancels pull_request and push runs alone (keyed by event).
  const top = workflow?.concurrency;
  if (top && typeof top === "object") {
    const cancel = top["cancel-in-progress"];
    if (cancel === undefined || cancel === false) return out;
    const normalised = typeof cancel === "string"
      ? cancel.trim().replace(/\s+/g, " ")
      : undefined;
    if (normalised !== ALLOWED_TOP_LEVEL_CANCEL) {
      out.push(
        `workflow-level cancel-in-progress must be false for schedule and workflow_dispatch runs (use ${ALLOWED_TOP_LEVEL_CANCEL}): a cancelled run stops advisory-tracking partway through its issue writes`,
      );
    } else if (!String(top.group ?? "").includes("github.event_name")) {
      out.push(
        "workflow concurrency group must include github.event_name so a push or pull_request run never cancels a scheduled or manual run",
      );
    }
  }
  return out;
}

/** (e) No `pull_request_target` trigger. */
export function findPullRequestTarget(workflow: Workflow): string[] {
  return "pull_request_target" in triggers(workflow)
    ? ["pull_request_target trigger is forbidden"]
    : [];
}

/** (f) deno-audit must not run on pull_request. */
export function checkDenoAuditNotPrGate(workflow: Workflow): string[] {
  const job = workflow?.jobs?.["deno-audit"];
  if (!job) return ["deno-audit job is missing"];
  const cond = String(job.if ?? "");
  if (cond === "") {
    return ["deno-audit has no if: and would run on pull_request"];
  }
  if (cond.includes("pull_request") || cond.includes("push")) {
    return ["deno-audit must not run on pull_request or push"];
  }
  if (cond.includes("!=")) {
    return ["deno-audit must not use a negated event condition"];
  }
  if (!cond.includes("schedule")) {
    return ["deno-audit must run on schedule"];
  }
  const out: string[] = [];
  const matrix = job.strategy?.matrix;
  if (
    !matrix || typeof matrix !== "object" ||
    Object.keys(matrix).some((key) => key !== "inventory")
  ) {
    out.push(
      "deno-audit must declare a static inventory matrix without exclusions",
    );
  }
  for (const inventory of REQUIRED_INVENTORIES) {
    if (
      !Array.isArray(matrix?.inventory) || !matrix.inventory.includes(inventory)
    ) {
      out.push(`deno-audit matrix is missing inventory ${inventory}`);
    }
  }
  if (job.strategy?.["fail-fast"] !== false) {
    out.push(
      "deno-audit must set fail-fast: false so one inventory cannot cancel another",
    );
  }
  const parallel = job.strategy?.["max-parallel"];
  if (parallel !== undefined && (!Number.isInteger(parallel) || parallel < 2)) {
    out.push("deno-audit max-parallel must allow both inventories");
  }
  const audit = (Array.isArray(job.steps) ? job.steps : []).find((
    step: { name?: unknown },
  ) => step?.name === "Run deno audit");
  const expression = (value: unknown) =>
    typeof value === "string"
      ? value.replaceAll(" ", "").replaceAll("\t", "").replaceAll("\n", "")
        .replaceAll("\r", "")
      : "";
  if (
    expression(audit?.["working-directory"]) !== "${{matrix.inventory}}" ||
    expression(audit?.env?.INVENTORY) !== "${{matrix.inventory}}"
  ) {
    out.push(
      "deno-audit audit step must use matrix.inventory for its directory and INVENTORY environment",
    );
  }
  if (
    job["continue-on-error"] || audit?.["continue-on-error"] ||
    audit?.if !== undefined
  ) {
    out.push(
      "deno-audit inventories must run without suppressed errors or conditional audit steps",
    );
  }
  return out;
}
