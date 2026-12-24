/**
 * Every phase the work executor is given resolves under the default config
 * (Issue #4174).
 *
 * The phase list is read from the call sites, not copied from the table: a
 * new phase passed to the executor with no tier fails here. Idle-task scans
 * go through `runIdleTaskClaude` and are left out — their model is the
 * cadence stamp, and an unstamped scan is documented as leaving `model`
 * unset. They are not phase-table phases.
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import { resolveClaudeModel } from "../lib/claude_executor.ts";
import {
  CODEX_PHASE_EFFORT_DEFAULTS,
  CODEX_PHASE_MODEL_DEFAULTS,
  DEEPSEEK_PHASE_MODEL_DEFAULTS,
  GEMINI_PHASE_MODEL_DEFAULTS,
  PHASE_EFFORT_DEFAULTS,
  PHASE_MODEL_DEFAULTS,
} from "../lib/config_defaults.ts";

const LIB = decodeURIComponent(new URL("../lib/", import.meta.url).pathname);

const EXECUTOR =
  /(?:^|[^\w.])(?:[\w.]+\.)?(runClaudeWithTimeout|runClaudeWithRetry|runAgentTracked|runAgent|runner|ask)\s*\(/g;

/** Matches wherever PHASE_LIT or PHASE_IDENT could: no hit, no phase. */
const PHASE_FIELD = /phase\s*:/g;
const PHASE_LIT = /phase\s*:\s*["']([A-Za-z0-9_]+)["']/g;
const PHASE_IDENT = /phase\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/g;
const CONST_DEF =
  /(?:export\s+)?const\s+([A-Z][A-Z0-9_]+)\s*=\s*["']([A-Za-z0-9_]+)["']/g;

function walk(dir: string, out: string[]): void {
  for (const entry of Deno.readDirSync(dir)) {
    if (entry.name === "idle_task_templates") continue;
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory) walk(path, out);
    else if (entry.isFile && entry.name.endsWith(".ts")) out.push(path);
  }
}

function matchBrace(text: string, open: number): number | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let i = open; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === quote) quote = undefined;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return undefined;
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}

/** Object literal sitting in a function argument list. */
function isCallArgument(text: string, open: number): boolean {
  let before = open - 1;
  while (before >= 0 && /\s/.test(text[before]!)) before--;
  return before >= 0 && (text[before] === "(" || text[before] === ",");
}

/** Phase names the work executor is actually given. */
function executorPhases(): string[] {
  const files: string[] = [];
  walk(LIB, files);
  const constants = new Map<string, string>();
  const sources = files.map((path) => {
    const text = Deno.readTextFileSync(path);
    for (const match of text.matchAll(CONST_DEF)) {
      constants.set(match[1]!, match[2]!);
    }
    return { path, text };
  });

  const phases = new Set<string>();
  const add = (name: string | undefined) => {
    if (name) phases.add(name);
  };
  const addFromObject = (object: string) => {
    for (const match of object.matchAll(PHASE_LIT)) add(match[1]);
    for (const match of object.matchAll(PHASE_IDENT)) {
      const ident = match[1]!;
      if (constants.has(ident)) add(constants.get(ident));
    }
  };

  for (const { path, text } of sources) {
    // Only text holding a phase field can add a phase, so the costly scans
    // below run only on the files, and the objects, that hold one (Issue #6148).
    const fields = [...text.matchAll(PHASE_FIELD)].map((m) => m.index);
    if (fields.length === 0) continue;
    const callsExecutor = new RegExp(EXECUTOR.source, "g");
    let called = false;
    for (const match of text.matchAll(callsExecutor)) {
      const name = match[1]!;
      if (name === "runner" && !path.endsWith("/claude_runner.ts")) continue;
      called = true;
      const at = skipSpace(text, match.index! + match[0].length);
      if (text[at] === "{") {
        const end = matchBrace(text, at);
        if (end !== undefined) addFromObject(text.slice(at, end + 1));
      } else if (/[A-Za-z_]/.test(text[at] ?? "")) {
        const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(at))?.[0];
        if (!ident) continue;
        const assign = new RegExp(
          `(?:const|let|var)\\s+${ident}\\b[^=]*=\\s*\\{`,
          "g",
        );
        let last: RegExpExecArray | null = null;
        for (const found of text.slice(0, match.index).matchAll(assign)) {
          last = found;
        }
        if (!last) continue;
        const brace = text.indexOf("{", last.index);
        const end = matchBrace(text, brace);
        if (end !== undefined && end < match.index!) {
          addFromObject(text.slice(brace, end + 1));
        }
      }
    }
    if (!called) continue;
    const lastField = fields.at(-1)!;
    // An object is met once by itself and once inside each parent.
    const ends = new Map<number, number | undefined>();
    const endOf = (open: number): number | undefined => {
      if (!ends.has(open)) ends.set(open, matchBrace(text, open));
      return ends.get(open);
    };
    // Prompt specifications may be nested in a function or array. Inspect
    // each object's own fields; a phase in an outcome or callback is not
    // an executor phase merely because its enclosing function has a prompt.
    // A call argument that carries an executor option (timeoutSeconds)
    // beside its phase is forwarded into the executor. Clarification passes
    // runClaude an options object with no prompt of its own. An outcome
    // builder names a phase and carries no executor option, so it stays out.
    for (
      let i = text.indexOf("{");
      i !== -1 && i < lastField;
      i = text.indexOf("{", i + 1)
    ) {
      const end = endOf(i);
      if (end === undefined) continue;
      if (!fields.some((at) => at > i && at < end)) continue;
      let ownFields = "";
      for (let j = i + 1; j < end; j++) {
        if (text[j] === "{") {
          const nestedEnd = endOf(j);
          if (nestedEnd !== undefined) {
            j = nestedEnd;
            continue;
          }
        }
        ownFields += text[j];
      }
      if (/\bprompt\s*:/.test(ownFields)) addFromObject(ownFields);
      else if (
        isCallArgument(text, i) && /\btimeoutSeconds\b/.test(ownFields)
      ) {
        addFromObject(ownFields);
      }
    }
  }
  return [...phases].sort();
}

Deno.test("every phase passed to the work executor resolves under the default config (Issue #4174)", () => {
  const phases = executorPhases();
  assert(phases.includes("merge_conflict"), phases.join(", "));
  assert(phases.includes("compaction"), phases.join(", "));
  assert(phases.includes("clarification"), phases.join(", "));
  assertEquals(
    phases.includes("completion"),
    false,
    "outcome metadata is not a model invocation",
  );
  const missing = phases.filter((phase) => !PHASE_MODEL_DEFAULTS[phase]);
  assertEquals(
    missing,
    [],
    `phases with no default model: ${phases.join(", ")}`,
  );
  const empty = (): undefined => undefined;
  for (const phase of phases) {
    const claude = PHASE_MODEL_DEFAULTS[phase]!;
    assertEquals(resolveClaudeModel(phase, empty), claude, phase);
    assert(
      CODEX_PHASE_MODEL_DEFAULTS[phase],
      `${phase} has no Codex model`,
    );
    assert(
      GEMINI_PHASE_MODEL_DEFAULTS[phase],
      `${phase} has no Gemini model`,
    );
    assert(
      DEEPSEEK_PHASE_MODEL_DEFAULTS[phase],
      `${phase} has no DeepSeek model`,
    );
    assert(PHASE_EFFORT_DEFAULTS[phase], `${phase} has no Claude effort`);
    assert(
      CODEX_PHASE_EFFORT_DEFAULTS[phase],
      `${phase} has no Codex effort`,
    );
  }
});
