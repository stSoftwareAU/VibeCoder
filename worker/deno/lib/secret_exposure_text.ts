/**
 * Pure text helpers for spotting secret exposure in shell text (Issue #5863).
 *
 * Holds `encodedSecretCommand`, `secretWrittenFiles` and `envDataUploadReason`
 * and the private regexes and helpers they need, plus the advice
 * `SECRET_ON_COMMAND_ADVICE` shared by both scans (Issue #6213). It
 * deliberately imports no YAML-dependent module, so the fleet-review scripts
 * (which run under the repository-root config, with no `@std/yaml`) can load it
 * through `fleet_review_secret_scan.ts`; `secret_exfiltration_scanner.ts` uses
 * the same helpers for workflow audits.
 *
 * Pure: no I/O, never throws. Every regex here is free of overlapping
 * quantifiers and reads at most one line at a time, so hostile text cannot
 * cause catastrophic backtracking.
 *
 * Australian English throughout.
 *
 * @module
 */

/**
 * How a step hands its secret to a tool that reads another name, without
 * changing the `env:` row: the audit's advice and the fleet review's fix share
 * it, so they cannot contradict each other (Issue #6213). The example avoids
 * token-like names, whose value `redactSecrets` would mask when posted.
 */
export const SECRET_ON_COMMAND_ADVICE =
  "set the name the tool reads on that command only " +
  '(`TOOL_NAME="$ROW_NAME" git …`, with the real names)';

/** Strip matching surrounding single/double quotes from a trimmed scalar. */
export function unquote(value: string): string {
  const v = value.trim();
  const q = v[0];
  if ((q === '"' || q === "'") && v.endsWith(q) && v.length >= 2) {
    return v.slice(1, -1);
  }
  return v;
}

/** `${{ secrets.X }}` / `${{ secrets['X'] }}` reference. */
const SECRETS_EXPR = /\$\{\{\s*secrets[.[]/;
export const TOJSON_SECRETS = /\btojson\(\s*secrets\s*\)/i;
const TOJSON_ENV = /\btojson\(\s*env\s*\)/i;
/** `$VAR`, `${VAR`, `$env:VAR` — group 1 is the variable name. */
const VAR_REF = /\$(?:env:)?\{?([A-Za-z_][A-Za-z0-9_]*)/g;
/** `${VAR:N}` / `${VAR:N:M}` / `${VAR: -N}` — group 1 is the variable name. */
const VAR_SLICE =
  /\$\{([A-Za-z_][A-Za-z0-9_]*):(?:[0-9]+| -[0-9]+)(?::-?[0-9]+)?\}/g;
/** Encoding command words, matched as whole words in a command. */
const ENCODER_WORD =
  /(?:^|[\s|;&(`])(base64|basenc|xxd|od|hexdump|rev|fold)(?=$|[\s|;&)`])/;
const CUT_CHARS = /(?:^|[\s|;&(`])cut\s+-[A-Za-z]{0,4}c/;

const ENV_BARE = /(?:^|\|)\s*(?:env|set)\s*(?=$|[|>])/;
const PRINTENV = /(?:^|\|)\s*printenv(?=$|[\s|>])/;
const ENV_EXPORT = /(?:^|\|)\s*(?:export\s+-p|declare\s+-x)(?=$|[\s|>])/;
const PS_ENV_DUMP = /(?:^|\|)\s*(?:Get-ChildItem|gci|dir)\s+env:/i;

const REDIRECT_TARGET = />>?\s*("[^"\n]*"|'[^'\n]*'|[^\s|;&<>()"']+)/g;
const TEE_TARGET =
  /(?:^|[\s|])tee\s+(?:-[A-Za-z]+\s+)*("[^"\n]*"|'[^'\n]*'|[^\s|;&<>()"'-][^\s|;&<>()"']*)/g;

const GITHUB_ENV_PATH =
  /\$(?:\{|env:)?GITHUB_ENV\b|\$\{\{\s*(?:env\.GITHUB_ENV|github\.env)\s*\}\}/;

/**
 * Literal line patterns for each encoder name {@link encodedSecretCommand}
 * can return, so no regular expression is built from a variable.
 */
const ENCODER_LINE_RES: Readonly<Record<string, RegExp>> = {
  "slice": /\$\{[A-Za-z_][A-Za-z0-9_]*:/,
  "cut -c": CUT_CHARS,
  "base64": /(?:^|[\s|;&(`])base64(?=$|[\s|;&)`])/,
  "basenc": /(?:^|[\s|;&(`])basenc(?=$|[\s|;&)`])/,
  "xxd": /(?:^|[\s|;&(`])xxd(?=$|[\s|;&)`])/,
  "od": /(?:^|[\s|;&(`])od(?=$|[\s|;&)`])/,
  "hexdump": /(?:^|[\s|;&(`])hexdump(?=$|[\s|;&)`])/,
  "rev": /(?:^|[\s|;&(`])rev(?=$|[\s|;&)`])/,
  "fold": /(?:^|[\s|;&(`])fold(?=$|[\s|;&)`])/,
};

/** The line pattern for an encoder name returned by `encodedSecretCommand`. */
export function encoderLineRe(name: string): RegExp {
  return ENCODER_LINE_RES[name] ?? ENCODER_LINE_RES["base64"] as RegExp;
}

/**
 * Join `\` line continuations, then split into commands on `;`, `&&`, `||`
 * and newlines. Pipes are kept inside one segment so a pipeline is one unit.
 */
function commandSegments(text: string): string[] {
  const joined = text.replace(/\\\r?\n/g, " ").replace(/\|[ \t]*\r?\n/g, "| ");
  return joined.split(/;|&&|\|\||\r?\n/).map((s) => s.trim()).filter((s) =>
    s !== ""
  );
}

function referencesSecretVar(
  segment: string,
  secretVars: ReadonlySet<string>,
): boolean {
  if (secretVars.size === 0) return false;
  for (const m of segment.matchAll(VAR_REF)) {
    if (secretVars.has(m[1] as string)) return true;
  }
  return false;
}

function referencesSecret(
  segment: string,
  secretVars: ReadonlySet<string>,
): boolean {
  return SECRETS_EXPR.test(segment) || TOJSON_SECRETS.test(segment) ||
    referencesSecretVar(segment, secretVars);
}

function slicesSecretVar(
  segment: string,
  secretVars: ReadonlySet<string>,
): boolean {
  if (secretVars.size === 0) return false;
  for (const m of segment.matchAll(VAR_SLICE)) {
    if (secretVars.has(m[1] as string)) return true;
  }
  return false;
}

/**
 * For shell text, the encoding name when one command (pipeline) both
 * references a secret (`${{ secrets.X }}`, `toJSON(secrets)` or a var in
 * `secretVars`) and applies one of `base64`, `basenc`, `xxd`, `od`,
 * `hexdump`, `rev`, `fold` (returned as that word) or `cut -c` (returned as
 * `"cut -c"`); or `"slice"` when a var in `secretVars` is bash-sliced
 * (`${VAR:N}`, `${VAR:N:M}`, `${VAR: -N}`). Otherwise null.
 */
export function encodedSecretCommand(
  text: string,
  secretVars: ReadonlySet<string>,
): string | null {
  for (const segment of commandSegments(text)) {
    if (slicesSecretVar(segment, secretVars)) return "slice";
    if (!referencesSecret(segment, secretVars)) continue;
    const word = ENCODER_WORD.exec(segment);
    if (word) return word[1] as string;
    if (CUT_CHARS.test(segment)) return "cut -c";
  }
  return null;
}

function dumpsEnvironment(segment: string): boolean {
  return ENV_BARE.test(segment) || PRINTENV.test(segment) ||
    ENV_EXPORT.test(segment) || PS_ENV_DUMP.test(segment);
}

/** Strip quotes and leading `./` for comparing file targets. */
function normalisePath(value: string): string {
  let v = unquote(value);
  while (v.startsWith("./")) v = v.slice(2);
  return v;
}

/**
 * File targets (`>`, `>>`, `tee [-a] file`) of commands that reference a
 * secret, serialise `toJSON(secrets)`/`toJSON(env)`, or dump the environment.
 */
export function secretWrittenFiles(
  text: string,
  secretVars: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const segment of commandSegments(text)) {
    const sensitive = referencesSecret(segment, secretVars) ||
      TOJSON_ENV.test(segment) || dumpsEnvironment(segment);
    if (!sensitive) continue;
    for (const re of [REDIRECT_TARGET, TEE_TARGET]) {
      for (const m of segment.matchAll(re)) {
        const target = normalisePath(m[1] as string);
        if (target === "" || target.startsWith("/dev/")) continue;
        if (!out.includes(target)) out.push(target);
      }
    }
  }
  return out;
}

/**
 * Reason when an `actions/upload-artifact` `path:` value (possibly a
 * multi-line list; `!` exclusion lines are ignored) includes `GITHUB_ENV` or
 * one of `writtenFiles` — files a prior step wrote a secret, serialised
 * `secrets`/`env` context or an environment dump into; otherwise null.
 */
export function envDataUploadReason(
  pathText: string,
  writtenFiles: ReadonlySet<string>,
): string | null {
  const written = new Set([...writtenFiles].map(normalisePath));
  for (const rawLine of pathText.split("\n")) {
    const line = unquote(rawLine);
    if (line === "" || line.startsWith("!")) continue;
    if (GITHUB_ENV_PATH.test(line)) {
      return "the upload path includes `GITHUB_ENV`";
    }
    const norm = normalisePath(line);
    if (written.has(norm)) {
      return `the upload path includes \`${norm}\`, a file an earlier step ` +
        "wrote secret or environment data into";
    }
  }
  return null;
}
