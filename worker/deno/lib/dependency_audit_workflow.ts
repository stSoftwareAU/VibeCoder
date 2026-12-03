/**
 * Structural invariants of `.github/workflows/dependency-audit.yml`
 * (Issue #5717 — fix-aware dependency audit).
 *
 * Pure helpers over the parsed YAML (no I/O). Each returns a list of
 * violation messages; an empty list means the invariant holds.
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { readOnBlock } from "./workflow_trigger_scanner.ts";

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

/** (a) `pull_request` must carry no `paths` filter (`push` may). */
export function findPathFilters(workflow: Workflow): string[] {
  const t = triggers(workflow)["pull_request"] as
    | Record<string, unknown>
    | null
    | undefined;
  return t && typeof t === "object" && ("paths" in t || "paths-ignore" in t)
    ? ["pull_request must not carry a paths filter"]
    : [];
}

/** (g) advisory-qualification runs only on non-draft pull_request. */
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
  }
  return out;
}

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
  if (job.permissions?.issues !== "write") {
    out.push("advisory-tracking must have issues: write");
  }
  if (!stepRuns(job).some((r) => r.includes("advisory-track"))) {
    out.push("advisory-tracking does not run advisory-track");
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
  return [];
}
