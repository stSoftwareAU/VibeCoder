/**
 * Scope of the repo's `test:unit` task for the pre-push gate (Issue #5897).
 *
 * The pre-push gate passes the changed test files to `deno task test:unit <files>`.
 * When the task is `deno test ... <paths>`, optionally preceded by supported
 * assignments, literal paths and directory-prefixed globs provide its scope.
 * A changed file outside those paths must be left out here, because CI runs it under another task that grants the
 * permissions it needs. This module reads those paths out of the task value.
 *
 * Fail closed: whenever the task is anything this parser does not fully
 * understand (shell operators, substitutions beyond simple assignment references,
 * quoting outside leading assignments,
 * a glob without a literal directory, a command other than `deno test`,
 * an ambiguous flag, a path that is not tracked) it returns null, which means
 * "keep today's selection". It never drops files on doubt.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

/** Unsupported even in assignment values: never interpret shell syntax. */
const SHELL_METACHARS = "\n\r&|;<>`(){}\\";

/**
 * Skip leading NAME=value words without expanding them. Only simple $NAME
 * references are accepted; quotes may group spaces inside assignment values.
 * The general command tokenisers tolerate malformed quotes or lose assignment
 * boundaries, so this deliberately reads only this narrow prefix grammar.
 */
function afterAssignments(command: string): string | null {
  const assignment = /[A-Za-z_][A-Za-z0-9_]*=/y;
  let at = 0;
  while (at < command.length) {
    assignment.lastIndex = at;
    if (!assignment.test(command)) return command.slice(at);
    at = assignment.lastIndex;
    let quote = "";
    for (; at < command.length; at++) {
      const char = command[at]!;
      if (char === quote) {
        quote = "";
      } else if (quote === "" && (char === "'" || char === '"')) {
        quote = char;
      } else if (quote === "" && (char === " " || char === "\t")) {
        break;
      } else if (char === "$" && quote !== "'") {
        // Braced, command and special-parameter substitutions remain unknown.
        if (!/[A-Za-z_]/.test(command[at + 1] ?? "")) return null;
      }
    }
    if (quote !== "") return null;
    while (command[at] === " " || command[at] === "\t") at++;
  }
  return null;
}

/** `deno test` flags that take a separate value, so the next token is not a path. */
const VALUED_FLAGS = new Set([
  "--filter",
  "--coverage-threshold",
  "--reporter",
  "--junit-path",
  "--retry",
  "--repeats",
  "--shard",
  "--related",
  "--ext",
  "--import-map",
  "--node-modules-linker",
  "-c",
  "--config",
  "--cert",
  "--min-dep-age",
  "--inspect-publish-uid",
  "--location",
  "--seed",
  "--preload",
  "--require",
  "--conditions",
]);

/** The command string of a `test:unit` task, or null when it has none. */
function taskCommand(task: unknown): string | null {
  if (typeof task === "string") return task;
  if (task === null || typeof task !== "object") return null;
  const command = (task as { command?: unknown }).command;
  return typeof command === "string" ? command : null;
}

/**
 * Normalise one positional path: null when it is absolute or climbs with `..`,
 * otherwise its segments with `.` and empty segments dropped ("." when none remain).
 */
function normalisePath(raw: string): string | null {
  if (raw.startsWith("/")) return null;
  const segments = raw.split("/");
  if (segments.includes("..")) return null;
  const kept = segments.filter((segment) => segment !== "" && segment !== ".");
  return kept.length === 0 ? "." : kept.join("/");
}

/** Whether a normalised path is "." or names a tracked file or directory prefix. */
function pathExists(path: string, tracked: readonly string[]): boolean {
  if (path === ".") return true;
  return tracked.some((file) => file === path || file.startsWith(path + "/"));
}

/**
 * The root-relative paths the `test:unit` task value (a string, or a Deno task object
 * with a string `command`) names for `deno test`, or null when it names none the gate
 * can trust. `tracked` is the root-relative tracked file list.
 */
export function unitTestTaskScope(
  task: unknown,
  tracked: readonly string[],
): string[] | null {
  const command = taskCommand(task);
  if (command === null) return null;

  const trimmed = command.trim();
  if ([...SHELL_METACHARS].some((char) => trimmed.includes(char))) return null;
  const remaining = afterAssignments(trimmed);
  if (remaining === null || /[$'"]/.test(remaining)) return null;

  const tokens = remaining.split(/\s+/);
  if (tokens[0] !== "deno" || tokens[1] !== "test") return null;

  const positionals: string[] = [];
  for (let i = 2; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined || token === "--") break;
    if (token.startsWith("-")) {
      if (token.includes("=")) continue;
      // `--lock` may or may not take a value, so the next token is ambiguous.
      if (token === "--lock") return null;
      if (VALUED_FLAGS.has(token)) i++;
      continue;
    }
    positionals.push(token);
  }
  if (positionals.length === 0) return null;

  const scope: string[] = [];
  for (const raw of positionals) {
    // A glob's entire match stays below the directory before its first wildcard.
    // Check the whole path first: a later `..` could escape that directory.
    if (normalisePath(raw) === null) return null;
    const wildcard = raw.search(/[*?\[]/);
    const slash = wildcard === -1 ? -1 : raw.lastIndexOf("/", wildcard);
    if (wildcard !== -1 && slash === -1) return null;
    const normalised = normalisePath(
      wildcard === -1 ? raw : raw.slice(0, slash),
    );
    if (normalised === null || !pathExists(normalised, tracked)) return null;
    if (!scope.includes(normalised)) scope.push(normalised);
  }
  return scope;
}

/** Whether a root-relative file lies inside one of the scope paths ("." covers everything). */
export function inUnitTaskScope(
  file: string,
  scope: readonly string[],
): boolean {
  const relative = file.startsWith("./") ? file.slice(2) : file;
  return scope.some((p) =>
    p === "." || relative === p || relative.startsWith(p + "/")
  );
}
