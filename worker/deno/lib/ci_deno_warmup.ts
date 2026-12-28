/**
 * Finds the warm-up steps that CI runs before its unit-test step, so the
 * pre-push gate can repeat them (Issue #5897).
 *
 * CI's unit-test job runs a `deno task <warm-up>` step first, to fill a cache
 * that needs network access, while `deno task test:unit` has none. The
 * pre-push gate runs `test:unit` on its own, so it can fail where CI passes.
 * This module reads one workflow file's text and reports, per working
 * directory, the warm-up task names that CI runs before `deno task test:unit`
 * in the same job.
 *
 * The YAML parser is imported by its full `jsr:` specifier, not the bare
 * `@std/yaml` import-map entry, because the git pre-push hook runtime cannot
 * resolve the bare specifier.
 *
 * Step `env` is deliberately not copied. A cache directory pointed into the
 * checkout would leave files in the repair's tree.
 *
 * A job or warm-up step with an `if:` condition is used only when the
 * condition plainly holds for a pull_request run in which every needed job
 * succeeds and sets no output: absent, `true`, `always()`, `success()`,
 * `!cancelled()`, a `github.event_name ==`/`!=` comparison that admits
 * `pull_request`, a `needs.<job>.result` comparison that admits `success`, a
 * `needs.<job>.outputs.<name> !=` comparison with a non-empty literal, or
 * several of these joined by `&&` (Issue #6250). Any other condition,
 * including one this module cannot evaluate, leaves the job or step out, so
 * the gate never runs a task CI may skip for a pull request.
 *
 * Limitation: a `cd x && deno task test:unit` line and the
 * `deno task --cwd` form are not matched.
 *
 * Australian English spelling throughout.
 */
// Full specifier, as cargo_deny_gate.ts uses: the hook runtime cannot resolve
// the bare `@std/yaml` import-map entry.
// deno-lint-ignore no-import-prefix
import { parse as parseYaml } from "jsr:@std/yaml@^1.0.12/parse";
import { logicalLines, triggersOn } from "./ci_mutation_contract.ts";

export interface UnitTestWarmupScan {
  /** Per directory the unit task runs in (repo-relative, "." for the top), the warm-up task names in step order, deduplicated. */
  warmups: Record<string, string[]>;
  /** Workflow files whose text names `test:unit` but could not be parsed, so their warm-up steps were not read. */
  notChecked: string[];
}

type Mapping = Record<string, unknown>;

/** A `deno task test:unit` line, optionally followed by arguments. */
const UNIT_TEST_LINE = /^deno task test:unit(?:\s|$)/;

/** A whole line that is exactly `deno task <name>`. */
const WARM_UP_LINE = /^deno task ([A-Za-z0-9][A-Za-z0-9:_.-]*)$/;

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyScan(): UnitTestWarmupScan {
  return { warmups: {}, notChecked: [] };
}

/** A workflow that could not be parsed is reported only if it names `test:unit`. */
function unparsedScan(fileName: string, text: string): UnitTestWarmupScan {
  return text.includes("test:unit")
    ? { warmups: {}, notChecked: [fileName] }
    : emptyScan();
}

/**
 * A working-directory value as a repo-relative directory, `.` for the top.
 * Returns `null` when the value is not a plain path (it holds `$`, is absolute
 * or home-relative, or has a `..` segment), so the step is treated as unknown.
 */
function normaliseDir(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.includes("$") || value.startsWith("/") || value.startsWith("~")) {
    return null;
  }
  const segments = value.split("/");
  if (segments.includes("..")) return null;
  const kept = segments.filter((segment) => segment !== "" && segment !== ".");
  return kept.length === 0 ? "." : kept.join("/");
}

/** The `defaults.run.working-directory` value of a job or a workflow. */
function runWorkingDirectory(container: Mapping): unknown {
  const defaults = container.defaults;
  if (!isMapping(defaults)) return undefined;
  const run = defaults.run;
  return isMapping(run) ? run["working-directory"] : undefined;
}

/** `${{ … }}` around a whole condition, which GitHub reads the same as the bare expression. */
const EXPRESSION_WRAP = /^\$\{\{([\s\S]*)\}\}$/;

/** Conditions that hold on every run in which the steps before them passed. */
const ALWAYS_RUNS: ReadonlySet<string> = new Set([
  "true",
  "always()",
  "success()",
  "!cancelled()",
]);

/** `github.event_name == 'x'` or `!= 'x'`, single or double quoted. */
const EVENT_NAME_TEST =
  /^github\.event_name\s*(==|!=)\s*(?:'([^']*)'|"([^"]*)")$/;

/** `needs.<job>.result == 'x'` or `!= 'x'`, single or double quoted. */
const NEEDS_RESULT_TEST =
  /^needs\.[A-Za-z_][A-Za-z0-9_-]*\.result\s*(==|!=)\s*(?:'([^']*)'|"([^"]*)")$/;

/** `needs.<job>.outputs.<name> != 'x'` with a non-empty literal: it holds when the output is unset. */
const NEEDS_OUTPUT_UNSET_TEST =
  /^needs\.[A-Za-z_][A-Za-z0-9_-]*\.outputs\.[A-Za-z_][A-Za-z0-9_-]*\s*!=\s*(?:'[^']+'|"[^"]+")$/;

/**
 * Whether one condition, with no `&&`, plainly holds for a pull_request run in
 * which every needed job succeeds and sets no output (Issue #6250).
 */
function plainlyHolds(text: string): boolean {
  if (ALWAYS_RUNS.has(text) || NEEDS_OUTPUT_UNSET_TEST.test(text)) return true;
  const event = EVENT_NAME_TEST.exec(text);
  const test = event ?? NEEDS_RESULT_TEST.exec(text);
  if (test === null) return false;
  const expected = event === null ? "success" : "pull_request";
  return ((test[2] ?? test[3]) === expected) === (test[1] === "==");
}

/**
 * Whether a job or step `if:` condition plainly runs for a pull_request
 * event. An absent condition runs; `false` and an event test that excludes
 * `pull_request` do not; any condition this cannot evaluate does not either,
 * so a step CI may skip is never run by the gate. Every part of an `&&`
 * condition must hold. A literal or bracket that holds an `&&` splits into
 * parts that match nothing, so it counts as one this cannot evaluate.
 */
export function runsOnPullRequest(condition: unknown): boolean {
  if (condition === undefined || condition === null) return true;
  if (typeof condition === "boolean") return condition;
  if (typeof condition !== "string") return false;
  let text = condition.trim();
  const wrapped = EXPRESSION_WRAP.exec(text);
  if (wrapped) text = (wrapped[1] as string).trim();
  return text.split("&&").every((part) => plainlyHolds(part.trim()));
}

/**
 * Walks one job's steps in order. A warm-up step is recorded as a candidate;
 * a unit-test step takes the earlier candidates in its own directory.
 */
function scanJob(
  workflow: Mapping,
  job: Mapping,
  steps: unknown[],
  warmups: Map<string, string[]>,
): void {
  const jobRaw = runWorkingDirectory(job) ?? runWorkingDirectory(workflow);
  const jobDir = normaliseDir(jobRaw ?? ".");
  const earlier: { dir: string; name: string }[] = [];

  for (const step of steps) {
    if (!isMapping(step)) continue;
    const run = step.run;
    if (typeof run !== "string") continue;
    const stepRuns = runsOnPullRequest(step.if);

    const stepRaw = step["working-directory"];
    const stepDir = stepRaw === undefined || stepRaw === null
      ? jobDir
      : normaliseDir(stepRaw);
    if (stepDir === null) continue;

    const lines = logicalLines(run)
      .map((line) => line.trim())
      .filter((line) => line !== "" && !line.startsWith("#"));

    const [only] = lines;
    if (lines.length === 1 && only !== undefined) {
      const name = WARM_UP_LINE.exec(only)?.[1];
      if (name !== undefined && name !== "test:unit" && stepRuns) {
        earlier.push({ dir: stepDir, name });
      }
    }

    if (lines.some((line) => UNIT_TEST_LINE.test(line))) {
      const names = warmups.get(stepDir) ?? [];
      warmups.set(stepDir, names);
      for (const candidate of earlier) {
        if (candidate.dir === stepDir && !names.includes(candidate.name)) {
          names.push(candidate.name);
        }
      }
    }
  }
}

/**
 * The warm-up task names that a pull_request workflow runs before
 * `deno task test:unit`, per directory. A parse failure or a non-mapping
 * document is reported through `notChecked` when the text names `test:unit`.
 * Never throws.
 */
export function scanWorkflowForUnitTestWarmups(
  fileName: string,
  text: string,
): UnitTestWarmupScan {
  let doc: unknown;
  try {
    doc = parseYaml(text);
  } catch {
    return unparsedScan(fileName, text);
  }
  if (!isMapping(doc)) return unparsedScan(fileName, text);
  if (!triggersOn(doc, "pull_request")) return emptyScan();

  const warmups = new Map<string, string[]>();
  const jobs = doc.jobs;
  if (isMapping(jobs)) {
    for (const job of Object.values(jobs)) {
      if (
        isMapping(job) && Array.isArray(job.steps) && runsOnPullRequest(job.if)
      ) {
        scanJob(doc, job, job.steps, warmups);
      }
    }
  }
  return { warmups: Object.fromEntries(warmups), notChecked: [] };
}

/**
 * Unions several scans: warm-up names are merged per directory in first-seen
 * order and deduplicated, and `notChecked` entries are concatenated and
 * deduplicated.
 */
export function mergeUnitTestWarmupScans(
  scans: readonly UnitTestWarmupScan[],
): UnitTestWarmupScan {
  const warmups = new Map<string, string[]>();
  const notChecked: string[] = [];
  for (const scan of scans) {
    for (const [dir, names] of Object.entries(scan.warmups)) {
      const merged = warmups.get(dir) ?? [];
      warmups.set(dir, merged);
      for (const name of names) {
        if (!merged.includes(name)) merged.push(name);
      }
    }
    for (const file of scan.notChecked) {
      if (!notChecked.includes(file)) notChecked.push(file);
    }
  }
  return { warmups: Object.fromEntries(warmups), notChecked };
}
