/**
 * Which workflows a job's steps start by dispatch (Issue #6567).
 *
 * Events raised by the job token start no other workflow except through
 * `workflow_dispatch` and `repository_dispatch`, so `gh workflow run` is the
 * ordinary way to chain workflows: a target of an automated dispatch does not
 * start "only by hand". Reads live commands only (no comments, `echo` or dry
 * runs). Pure; never throws.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { isRecord } from "./artifact_upload_scanner.ts";
import {
  commandIndex,
  removeQuotes,
  shellCommands,
} from "./shell_command_words.ts";

/** What one job's or composite action's steps dispatch. */
export interface DispatchReferences {
  /** Workflow selectors: a file name, a path or a `name:`. */
  targets: string[];
  /** A dispatch whose target the YAML does not name. */
  unresolved: boolean;
}

/** `gh workflow run` and `gh api` options that take a separate value word. */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "-R",
  "--repo",
  "-r",
  "--ref",
  "-f",
  "--raw-field",
  "-F",
  "--field",
]);

/** The REST dispatch endpoint, as `gh api` and `curl` spell it. */
const DISPATCH_URL = /actions\/workflows\/([^/\s'"?]+)\/dispatches\b/g;

/** Actions whose purpose is to start a workflow named by their inputs. */
const DISPATCH_ACTION = /workflow-dispatch|trigger-workflow/i;

/** Marks an expression or variable, so its target is not a literal. */
const DYNAMIC = /[$`]/;

/** How far `"$(…)"` and `bash -c "…"` bodies are followed. */
const MAX_NESTING = 3;

/** Replace each `${{ … }}` with one shell-safe word (linear scan). */
function maskExpressions(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const open = text.indexOf("${{", from);
    const close = open < 0 ? -1 : text.indexOf("}}", open + 3);
    if (close < 0) return out + text.slice(from);
    out += `${text.slice(from, open)}$EXPR`;
    from = close + 2;
  }
}

function addTarget(selector: string, into: DispatchReferences): void {
  // A numeric id names no file or workflow name in the checkout.
  if (selector === "" || DYNAMIC.test(selector) || /^\d+$/.test(selector)) {
    into.unresolved = true;
  } else {
    into.targets.push(selector);
  }
}

function addUrlTargets(text: string, into: DispatchReferences): void {
  for (const match of text.matchAll(DISPATCH_URL)) addTarget(match[1]!, into);
}

/** Collect the target of a `gh workflow run` starting at `words[at]`. */
function addRunTarget(
  words: readonly string[],
  at: number,
  into: DispatchReferences,
): void {
  const operands: string[] = [];
  for (let i = at + 1; i < words.length && operands.length < 3; i++) {
    const word = removeQuotes(words[i]!);
    if (word.startsWith("-")) {
      if (VALUE_OPTIONS.has(word)) i++;
    } else {
      // An unquoted word may close the substitution the command sits in.
      operands.push(
        /^["']/.test(words[i]!) ? word : word.replace(/[)`]+$/, ""),
      );
    }
  }
  if (operands[0] === "workflow" && operands[1] === "run") {
    addTarget(operands[2] ?? "", into);
  }
}

function scanScript(
  script: string,
  into: DispatchReferences,
  depth: number,
): void {
  for (const { words } of shellCommands(script)) {
    const command = words[commandIndex(words)];
    if (command === "echo" || command === "printf") continue;
    if (words.includes("--dry-run")) continue;
    for (let i = 0; i < words.length; i++) {
      const word = removeQuotes(words[i]!);
      addUrlTargets(word, into);
      if (/(?:^|\$\(|[`(])gh$/.test(word)) addRunTarget(words, i, into);
      if (depth >= MAX_NESTING || !/\s/.test(word)) continue;
      const substitution = word.indexOf("$(");
      if (words[i - 1] === "-c") scanScript(word, into, depth + 1);
      else if (substitution >= 0) {
        scanScript(word.slice(substitution + 2), into, depth + 1);
      }
    }
  }
}

/** Every dispatch the steps make. */
export function dispatchReferences(steps: unknown): DispatchReferences {
  const found: DispatchReferences = { targets: [], unresolved: false };
  for (const step of Array.isArray(steps) ? steps.filter(isRecord) : []) {
    const { run, uses } = step;
    if (typeof run === "string") {
      scanScript(maskExpressions(run), found, 0);
    }
    if (typeof uses === "string" && DISPATCH_ACTION.test(uses)) {
      found.unresolved = true;
    }
    const script = isRecord(step["with"]) ? step["with"]["script"] : undefined;
    if (typeof script === "string") {
      // `actions/github-script` takes the target as a JavaScript value.
      if (script.includes("createWorkflowDispatch")) found.unresolved = true;
      addUrlTargets(maskExpressions(script), found);
    }
  }
  return found;
}
