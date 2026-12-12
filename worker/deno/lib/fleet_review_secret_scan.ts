/**
 * Deterministic secret-exposure scan for fleet and Dependabot PR review
 * (Issue #5863).
 *
 * Reads a unified diff and reports the blocking findings named by
 * `CODING-STANDARDS.md` "Never expose a secret, widen its scope or add test
 * start-up code":
 *
 * - under `.github/workflows/` or `.github/actions/` (any depth), on ADDED
 *   lines:
 *   - a secret read: a `secrets.NAME` or `secrets[...]` reference inside a
 *     `${{ }}` expression (each span runs from `${{` to the next `}}`), other
 *     than a literal `GITHUB_TOKEN` key; a `secrets[...]` key that is not a
 *     quoted literal is a read chosen at run time and counts; so do
 *     `toJSON(secrets)` and a `secrets: inherit` line;
 *   - an outbound network call whose URL hosts are not all package hosts (a
 *     loopback host, `localhost`, `127.x.x.x` or `[::1]`, never leaves the
 *     runner and is allowed), or whose host cannot be read (fail closed). A
 *     network command word (below) or an interpreter network API
 *     (`INTERPRETER_NETWORK`) is judged; so is any shell or script row (a row
 *     with no YAML key, or whose key is `run` or `script`) that names an
 *     `http(s)://` URL, whatever it calls, unless every command on it is `echo`
 *     or `printf`. Comments and value rows (`name:`, `uses:`, `url:` under
 *     `environment:`, `env:` values …) are not shell code. The command words are
 *     `curl`, `wget`, `Invoke-WebRequest`, `iwr`, `Invoke-RestMethod`, `irm`,
 *     `nc`, `ncat` and `netcat`, recognised only as the command word of a
 *     shell segment (split at `;`, `&`, `|`, `(`, backtick and `$(`), after
 *     any of the prefixes `sudo`, `xargs`, `exec`, `time`, `if`, `!`, `then`,
 *     `do`, `else`, `command`, `nohup`, `env`, and the shells `bash`, `sh`,
 *     `zsh`, `pwsh` and `powershell` (each optionally followed by its `-c` /
 *     `-Command` flag). Leading and trailing quotes are stripped from each
 *     word, so `bash -c "curl https://evil.example"` is read as a `curl`;
 *   - in a deployment workflow under `.github/workflows/` only (one whose file
 *     name matches deploy, release or publish, or whose hunks show an
 *     `environment:` row; rows outside the hunks are not seen), an added
 *     `push` trigger that names a branch other than `main` or `master` (inline,
 *     as items under `branches:`, or as a one-row flow mapping such as
 *     `push: { branches: [dev] }`; quotes stripped), that carries
 *     `branches-ignore:`, or that shows neither `branches:` nor `tags:` (a
 *     `push` whose children run past the hunk is flagged, fail closed). `on:`
 *     as a block list (`- push`) is a push on every branch. A `push` whose
 *     `on:` parent is not in the hunk is taken as the trigger, since `push` is
 *     a trigger key only under `on:`; with no visible parent only a bare
 *     `push:` or a flow mapping is judged, so `with: push: true` is not. The
 *     default branch is `main` or `master`;
 *   - a repository or organisation secret write: `gh secret set` without
 *     `--env`/`-e`, or with `--org`/`-o` (`--user`/`-u` is user scope, not
 *     judged), or a `gh api` write to an `actions/secrets/` path: an explicit
 *     `PUT`/`POST`, or fields (`-f`, `-F`, `--field`, `--raw-field`, `--input`)
 *     with no explicit method, since gh sends those as a `POST`. The `gh`
 *     words are read through `normaliseGhArgs`, so `-iXPUT` and `-X=PUT` read
 *     as gh reads them. A code row that calls the `actions/secrets` endpoint
 *     directly (`curl -X PUT https://…/actions/secrets/X`, on any host) is the
 *     same write. An `environments/<env>/secrets/` path is not one, and an
 *     explicit `GET` is a read;
 *   - an `actions/upload-artifact` step whose `path:` carries `GITHUB_ENV` or
 *     a file a step wrote secret or environment data into. The step and the
 *     written files are assembled from every new-side line the hunks show
 *     (added and context); the step is flagged when its `uses:` or `path:`
 *     rows are added, or when a written file it uploads comes from an added
 *     line. An inline `- run: env > f` row is read as its shell command, the
 *     same as a `run: |` block line. Lines outside the hunks are not seen, so
 *     a step or a write the diff does not show is not judged;
 * - a NEW test start-up file (`isTestStartupFile`) whose start-up code reads
 *   the environment or makes network calls. An edited test file is not
 *   judged by this rule: the rule is about new test files.
 *
 * "Added" means added: an added line whose trimmed text equals a removed
 * line's trimmed text in the same file (re-indented or moved) is not a new
 * secret read or network call. A changed line is still judged. A file whose
 * path git quoted cannot be read; under `.github/` or when it looks like a
 * test file it is a blocking finding (fail closed).
 *
 * The fleet reviewer (`gate.ts` computes it, `post.ts` applies it through
 * `applyDummyTestScan`) treats every finding as blocking whatever the model
 * said. Package hosts are the `registry` and `github` hosts of
 * `BUILTIN_EGRESS_RULES` (exact match); loopback hosts are allowed as well.
 * No regular expression in this module
 * has two quantifiers that can match the same characters with only optional
 * tokens between them; `${{ }}` spans and quote trimming use index loops.
 *
 * Australian English throughout.
 *
 * @module
 */

import { parseHunks } from "./dummy_test_scan.ts";
import type { Hunk } from "./dummy_test_scan.ts";
import { BUILTIN_EGRESS_RULES } from "./egress_allowlist.ts";
import { normaliseGhArgs } from "./gh_flag_parser.ts";
import { inlineSafe } from "./review_checklists.ts";
import {
  envDataUploadReason,
  secretWrittenFiles,
  TOJSON_SECRETS,
  unquote,
} from "./secret_exposure_text.ts";
import {
  isTestStartupFile,
  scanTestStartupCode,
} from "./test_startup_code_scanner.ts";

export interface SecretExposureFinding {
  file: string;
  line: number;
  problem: string;
  fix: string;
}

export interface SecretExposureScan {
  findings: SecretExposureFinding[];
}

/** Bound, so a huge diff cannot produce an unreadable review. */
export const MAX_SECRET_EXPOSURE_FINDINGS = 25;

const RULE_REF =
  'a blocking finding under CODING-STANDARDS.md "Never expose a secret, widen its scope or add test start-up code"';

const PACKAGE_HOSTS: ReadonlySet<string> = new Set(
  BUILTIN_EGRESS_RULES
    .filter((r) => r.purpose === "registry" || r.purpose === "github")
    .map((r) => r.host.toLowerCase()),
);

const WORKFLOW_PATH = /^\.github\/(?:workflows|actions)\//;
const SECRET_DOT = /\bsecrets\.([A-Za-z_][A-Za-z0-9_-]*)/gi;
const SECRET_BRACKET = /\bsecrets\s*\[/gi;
const SECRETS_INHERIT = /^\s*secrets:\s*inherit\b/;
const URL_AUTHORITY = /https?:\/\/([^\s/"'`\\)<>?#]*)/gi;
/** A URL whose path runs to `/actions/secrets` (the repo or org endpoint). */
const REST_SECRETS_PATH =
  /https?:\/\/[^\s"'`]*\/actions\/secrets(?:[\/?#\s"'`)]|$)/i;
const HOST_SHAPE = /^[a-z0-9][a-z0-9.-]*$/;
/** Loopback never leaves the runner, so a call to it is not outbound. */
const LOOPBACK_HOST = /^(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/;
const YAML_PREFIX = /^\s*(?:-\s+)?/;
const YAML_RUN_PREFIX = /^\s*(?:-\s+)?run:[ \t]*/;
const YAML_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/;
const SEGMENT_SPLIT = /[;&|(`]|\$\(/;
const WORD_SPLIT = /\s+/;
const BLOCK_SCALAR = /^[|>][-+]?$/;
const LIST_DASH = /^-\s+/;
const LIST_ITEM = /^\s*-(?:\s|$)/;
const NO_VARS: ReadonlySet<string> = new Set();
const QUOTED_PATH_RISK = /\.github\/|test|spec|conftest|setup/i;
const NETWORK_COMMANDS: ReadonlySet<string> = new Set([
  "curl",
  "wget",
  "invoke-webrequest",
  "iwr",
  "invoke-restmethod",
  "irm",
  "nc",
  "ncat",
  "netcat",
]);
/** Shell commands that only print: a URL named on a row of these is not a call. */
const ECHO_COMMANDS: ReadonlySet<string> = new Set(["echo", "printf"]);
/**
 * Interpreter network APIs (Python, Node, `actions/github-script`, Ruby,
 * PowerShell .NET, bash `/dev/tcp`): a call made from `python -c`, `node -e`
 * or a `script:` body never starts with a network command word.
 */
const INTERPRETER_NETWORK =
  /\bfetch\s*\(|\burllib\b|\brequests\.[A-Za-z_]+\s*\(|\bhttpx?\.|\bhttps?\.(?:get|request)\s*\(|\bXMLHttpRequest\b|\baxios\b|\bNet::HTTP\b|\bsocket\.(?:socket|create_connection)\b|\bnet\.connect\b|\bWebClient\b|\/dev\/(?:tcp|udp)\//;
/**
 * Workflow and action keys whose values are labels or references, never code:
 * an interpreter API named there (`name: Check urllib`) is not a call.
 */
const METADATA_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "id",
  "uses",
  "if",
  "title",
  "author",
]);
/** A deployment job's `environment:` key (a list item or a plain key). */
const ENVIRONMENT_KEY = /^(?:-\s+)?environment\s*:/;
const COMMAND_PREFIXES: ReadonlySet<string> = new Set([
  "sudo",
  "xargs",
  "exec",
  "time",
  "if",
  "!",
  "then",
  "do",
  "else",
  "command",
  "nohup",
  "env",
]);
const SHELLS: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "pwsh",
  "powershell",
]);
const SHELL_COMMAND_FLAGS: ReadonlySet<string> = new Set(["-c", "-command"]);
const UPLOAD_ARTIFACT = /\buses:\s*['"]?actions\/upload-artifact\b/;
const PATH_KEY = /^(\s*)path:([^\n]*)/;
const ITEM_MARK = /^\s*-(?:\s+|$)/;
/** The default branches; a deployment workflow may push to these only. */
const DEFAULT_BRANCHES: ReadonlySet<string> = new Set(["main", "master"]); // allow-hardcoded-branch
const DEPLOY_NAME = /deploy|release|publish/i;
const SECRET_WRITE_METHODS: ReadonlySet<string> = new Set(["PUT", "POST"]);
/** `gh secret set` flags whose next word is their value, not a flag. */
const SECRET_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-b",
  "--body",
  "-f",
  "--body-file",
]);
const NON_DEFAULT_BRANCH =
  "Deployment trigger on a non-default branch added to a workflow";
const NO_FILTER =
  "a `push` trigger with no `branches` or `tags` filter runs on every branch";
const DEPLOY_FIX =
  "Keep deployment workflows on `push` to the default branch only.";
const SCOPE_FIX =
  "Write the secret into a default-branch-only Environment (`gh secret set NAME --env <environment>`), or ask the owner to set it out of band.";

interface Row {
  text: string;
  line: number;
  added: boolean;
}

interface LogicalRow extends Row {
  /** At least one of the joined added lines is not a moved line. */
  fresh: boolean;
}

const indentOf = (text: string) => text.length - text.trimStart().length;

/** Every new-side row of a hunk (added and context). */
function newSideRows(hunk: Hunk): Row[] {
  return hunk.lines.map((l) => ({
    text: l.text,
    line: l.line,
    added: l.added,
  }));
}

/**
 * Shell text of new-side rows for the shared shell helpers. An inline
 * `- run: env > f` row carries its command after the YAML key, so the key is
 * dropped (and a wholly quoted scalar unquoted); other rows are kept as is.
 */
function shellTextOf(rows: Row[]): string {
  return rows.map((r) => {
    const m = YAML_RUN_PREFIX.exec(r.text);
    return m ? unquote(r.text.slice(m[0].length)) : r.text;
  }).join("\n");
}

function snippet(text: string): string {
  return inlineSafe(text, 160);
}

const isQuote = (c: string | undefined) => c === '"' || c === "'";

/** The word without its leading and trailing quote runs (no regex). */
function trimQuotes(word: string): string {
  let start = 0;
  let end = word.length;
  while (start < end && isQuote(word[start])) start++;
  while (end > start && isQuote(word[end - 1])) end--;
  return word.slice(start, end);
}

/** An old-side row of a hunk: a context row or a removed one. */
interface OldRow {
  text: string;
  removed: boolean;
}

/**
 * The old-side rows of every hunk, by file. `parseHunks` keeps only new-side
 * lines, so this walks the hunks itself, counting old and new rows so a
 * removed line that starts `--` is not read as a file header.
 */
function oldSideHunksByFile(diff: string): Map<string, OldRow[][]> {
  const out = new Map<string, OldRow[][]>();
  const rows = diff.split("\n");
  let file = "";
  let i = 0;
  const count = (token: string | undefined) => {
    const comma = token === undefined ? -1 : token.indexOf(",");
    return comma < 0 ? 1 : Number(token!.slice(comma + 1));
  };
  while (i < rows.length) {
    const row = rows[i]!;
    i++;
    if (row.startsWith("+++ ")) {
      const path = row.slice(4).trim();
      file = path === "/dev/null"
        ? ""
        : path.startsWith("b/")
        ? path.slice(2)
        : path;
      continue;
    }
    if (!row.startsWith("@@ -")) continue;
    const tokens = row.slice(3).split(" ");
    let oldLeft = count(tokens[0]);
    let newLeft = count(tokens[1]);
    const hunk: OldRow[] = [];
    while (i < rows.length && (oldLeft > 0 || newLeft > 0)) {
      const r = rows[i]!;
      const mark = r[0];
      if (mark === "\\") {
        i++;
        continue;
      }
      if (mark === "+") {
        newLeft--;
      } else if (mark === "-") {
        oldLeft--;
        hunk.push({ text: r.slice(1), removed: true });
      } else if (mark === " " || r === "") {
        oldLeft--;
        newLeft--;
        hunk.push({ text: r.slice(1), removed: false });
      } else {
        break;
      }
      i++;
    }
    out.set(file, [...(out.get(file) ?? []), hunk]);
  }
  return out;
}

/** The trimmed text of every removed line in a file's old-side hunks. */
function removedTexts(hunks: OldRow[][]): Set<string> {
  return new Set(
    hunks.flatMap((h) => h.filter((r) => r.removed).map((r) => r.text.trim())),
  );
}

/**
 * Whether a removed `environment:` key belonged to a job that survives: the
 * nearest shallower row above it (its job) is kept, or is not in the hunk
 * (fail closed). A job deleted whole, its own key row removed, loses nothing.
 */
function environmentRemovedFromKeptJob(hunks: OldRow[][]): boolean {
  return hunks.some((hunk) =>
    hunk.some((row, i) => {
      if (!row.removed || !ENVIRONMENT_KEY.test(row.text.trim())) return false;
      const indent = indentOf(row.text);
      for (let j = i - 1; j >= 0; j--) {
        const above = hunk[j]!;
        const text = above.text.trim();
        if (text === "" || text.startsWith("#")) continue;
        if (indentOf(above.text) < indent) return !above.removed;
      }
      return true;
    })
  );
}

/** The inner text of every `${{ … }}` span on a line, to the next `}}`. */
function expressionsIn(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  while (from < text.length) {
    const open = text.indexOf("${{", from);
    if (open < 0) break;
    const close = text.indexOf("}}", open + 3);
    const end = close < 0 ? text.length : close;
    out.push(text.slice(open + 3, end));
    from = close < 0 ? text.length : close + 2;
  }
  return out;
}

/** The secret a `secrets[` at `at` reads: a quoted literal key, or null when dynamic. */
function bracketKey(expr: string, at: number): string | null {
  const rest = expr.slice(at).trimStart();
  const quote = rest[0];
  if (!isQuote(quote)) return null;
  const close = rest.indexOf(quote as string, 1);
  return rest.slice(1, close < 0 ? rest.length : close);
}

/** Secret reads on one line: the offending expression text, or null. */
function secretReadOn(text: string): string | null {
  if (text.trimStart().startsWith("#")) return null;
  if (SECRETS_INHERIT.test(text)) {
    return "`secrets: inherit` passes every secret";
  }
  for (const expr of expressionsIn(text)) {
    if (TOJSON_SECRETS.test(expr)) {
      return "`toJSON(secrets)` serialises every secret";
    }
    for (const s of expr.matchAll(SECRET_DOT)) {
      if ((s[1] as string).toUpperCase() !== "GITHUB_TOKEN") {
        return `reads the stored secret \`${inlineSafe(s[1] as string, 60)}\``;
      }
    }
    for (const s of expr.matchAll(SECRET_BRACKET)) {
      const key = bracketKey(expr, (s.index as number) + s[0].length);
      if (key === null) {
        return "reads a stored secret whose name is chosen at run time (`secrets[...]`)";
      }
      if (key.toUpperCase() !== "GITHUB_TOKEN") {
        return `reads the stored secret \`${inlineSafe(key, 60)}\``;
      }
    }
  }
  return null;
}

/**
 * Hosts a logical line names; null entries are hosts that cannot be read. A
 * bracketed IPv6 host (`[::1]:80`) is read up to its `]`; only loopback and
 * shaped hosts pass, so any other bracketed host stays unreadable.
 */
function hostsIn(text: string): (string | null)[] {
  const out: (string | null)[] = [];
  for (const m of text.matchAll(URL_AUTHORITY)) {
    let authority = m[1] as string;
    authority = authority.slice(authority.lastIndexOf("@") + 1);
    const close = authority.startsWith("[") ? authority.indexOf("]") : -1;
    const colon = authority.indexOf(":");
    const host = (close >= 0
      ? authority.slice(0, close + 1)
      : colon < 0
      ? authority
      : authority.slice(0, colon)).toLowerCase();
    out.push(HOST_SHAPE.test(host) || LOOPBACK_HOST.test(host) ? host : null);
  }
  return out;
}

/** A host a network call may name: a package host, or loopback (not outbound). */
const allowedHost = (host: string) =>
  PACKAGE_HOSTS.has(host) || LOOPBACK_HOST.test(host);

/** A shell command: its lowercased command word and the words after it. */
interface ShellCommand {
  name: string;
  args: string[];
}

/**
 * The command of each shell segment of a shell text: the first word that is
 * not a prefix, a shell or a shell's `-c` flag, quotes stripped. The network
 * and `gh secret` checks both read commands through this one walk.
 */
function shellCommandsIn(body: string): ShellCommand[] {
  const out: ShellCommand[] = [];
  for (const segment of body.split(SEGMENT_SPLIT)) {
    const words = segment.split(WORD_SPLIT).filter((w) => w !== "").map(
      trimQuotes,
    );
    let afterShell = false;
    let shellName = "";
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!;
      const lower = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
      if (afterShell && SHELL_COMMAND_FLAGS.has(lower)) {
        afterShell = false;
        continue;
      }
      afterShell = SHELLS.has(lower);
      if (afterShell) shellName = lower;
      if (afterShell || COMMAND_PREFIXES.has(lower)) continue;
      out.push({ name: lower, args: words.slice(i + 1) });
      break;
    }
    // A shell with no command after it (`| sh`) runs whatever it is fed.
    if (afterShell) out.push({ name: shellName, args: [] });
  }
  return out;
}

/**
 * The shell text of a logical row: the value of its `run:` or `script:` key, or
 * the row itself for a line of a block (a row with no YAML key). Null for a
 * comment or a row under any other key.
 */
function shellBodyOf(text: string): string | null {
  if (text.trimStart().startsWith("#")) return null;
  let body = text.slice((YAML_PREFIX.exec(text) as RegExpExecArray)[0].length);
  const key = YAML_KEY.exec(body);
  if (key) {
    if (key[1] !== "run" && key[1] !== "script") return null;
    body = body.slice(key[0].length);
  }
  return body;
}

/** Whether a line runs a network command (not a `uses:`/`with:` value). */
function networkCommandOn(text: string): boolean {
  const body = shellBodyOf(text);
  return body !== null &&
    shellCommandsIn(body).some((c) => NETWORK_COMMANDS.has(c.name));
}

/**
 * Whether a line is code: not a comment (`#` or `//` start) and not a metadata
 * value (`name:`, `uses:` and the like).
 */
function isCodeRow(text: string): boolean {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("#") || trimmed.startsWith("//")) return false;
  const key = YAML_KEY.exec(text.replace(YAML_PREFIX, ""));
  return !(key && METADATA_KEYS.has(key[1] as string));
}

/** Whether a line calls an interpreter's network API (code only). */
function interpreterNetworkOn(text: string): boolean {
  return isCodeRow(text) && INTERPRETER_NETWORK.test(text);
}

/**
 * Whether a `gh api` word passes a field or body (`-f`, `-F`, `--field`,
 * `--raw-field`, `--input`, attached or `=`-joined). gh sends such a request as
 * a POST unless a method is given.
 */
function isApiFieldFlag(w: string): boolean {
  if (w.startsWith("--")) {
    return ["--field", "--raw-field", "--input"].some((f) =>
      w === f || w.startsWith(`${f}=`)
    );
  }
  return w === "-f" || w === "-F";
}

/**
 * Whether `gh api` arguments name an `actions/secrets/` path and write to it:
 * an explicit PUT or POST, or fields with no explicit method (gh defaults to
 * POST). An explicit GET is a read, fields or not. The arguments have been
 * through `normaliseGhArgs`, so a shorthand value is already separated.
 */
function apiSecretWrite(args: string[]): boolean {
  let path = false;
  let explicit = false;
  let write = false;
  let fields = false;
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w === "-X" || w === "--method") {
      explicit = true;
      write ||= SECRET_WRITE_METHODS.has((args[i + 1] ?? "").toUpperCase());
      i++;
    } else if (w.startsWith("--method=")) {
      explicit = true;
      write ||= SECRET_WRITE_METHODS.has(
        w.slice("--method=".length).toUpperCase(),
      );
    } else if (isApiFieldFlag(w)) {
      fields = true;
    }
    if (w.includes("actions/secrets/")) path = true;
  }
  return path && (write || (!explicit && fields));
}

/**
 * The reason a `gh` command writes a secret into repository or organisation
 * scope, or null. The words go through `normaliseGhArgs` first, so shorthand
 * groups and attached values read as gh reads them. `gh secret set` without
 * `--env`/`-e`, or with `--org`/`-o`, does, unless it is user scope (`--user`
 * or `-u`); so does a `gh api` write to an `actions/secrets/` path (an explicit
 * PUT or POST, or fields with no explicit method; an `environments/<env>/
 * secrets/` path does not match). Leading flags before `api` or `secret` are
 * read too, as the conformance spellings require.
 */
function secretScopeWriteOn(text: string): string | null {
  const body = shellBodyOf(text);
  if (body === null) return null;
  for (const { name, args } of shellCommandsIn(body)) {
    if (name !== "gh") continue;
    const words = normaliseGhArgs(args);
    const set = words.findIndex((w, i) =>
      w === "secret" && words[i + 1] === "set"
    );
    if (set >= 0) {
      let env = false;
      let org = false;
      let user = false;
      for (let i = set + 2; i < words.length; i++) {
        const w = words[i]!;
        if (SECRET_VALUE_FLAGS.has(w)) {
          i++;
          continue;
        }
        if (w === "--user" || w === "-u") user = true;
        if (
          w === "--env" || w.startsWith("--env=") ||
          (w.startsWith("-e") && !w.startsWith("--"))
        ) env = true;
        if (
          w === "--org" || w.startsWith("--org=") ||
          (w.startsWith("-o") && !w.startsWith("--"))
        ) org = true;
      }
      if (!user && !env) return "`gh secret set` without `--env`";
      if (!user && org) return "`gh secret set` with `--org`";
    }
    if (words.includes("api") && apiSecretWrite(words)) {
      return "a `gh api` write to the repository or organisation secrets endpoint";
    }
  }
  return null;
}

/**
 * The reason a code row calls the repository or organisation secrets endpoint
 * directly (`curl`, `requests.put`, …), or null. Any host and any method count:
 * the path must run to `/actions/secrets`, so `environments/<env>/secrets/` does
 * not match.
 */
function restSecretWriteOn(text: string): string | null {
  return isCodeRow(text) && REST_SECRETS_PATH.test(text)
    ? "a direct REST call to the repository or organisation secrets endpoint"
    : null;
}

/**
 * A row for the trigger walk: the column of its content (after any `- `), its
 * key if it has one, and the text after that key.
 */
interface TriggerRow {
  indent: number;
  item: boolean;
  key: string | null;
  rest: string;
}

function triggerRowOf(text: string): TriggerRow {
  const dash = ITEM_MARK.exec(text);
  const indent = dash ? dash[0].length : indentOf(text);
  const content = text.slice(indent);
  const key = YAML_KEY.exec(content);
  return {
    indent,
    item: dash !== null,
    key: key ? (key[1] as string) : null,
    rest: (key ? content.slice(key[0].length) : content).trim(),
  };
}

/** The scalars of a YAML inline value (`a`, `[a, 'b']`), quotes stripped. */
function inlineValues(value: string): string[] {
  let v = value.split(" #")[0]!.trim();
  if (v.startsWith("[")) v = v.slice(1);
  if (v.endsWith("]")) v = v.slice(0, -1);
  return v.split(",").map((s) => trimQuotes(s.trim())).filter((s) => s !== "");
}

/** One `key: value` entry of a YAML flow mapping, the key unquoted. */
interface FlowPair {
  key: string;
  value: string;
}

/**
 * The entries of a flow mapping that opens and closes on one row (`{ a: [b,
 * c] }`), or null for any other value (a block value, or a mapping that runs
 * on). A comma inside `[ ]` or `{ }` does not split entries. One index walk.
 */
function flowMapOf(value: string): FlowPair[] | null {
  const v = value.split(" #")[0]!.trim();
  if (!v.startsWith("{") || !v.endsWith("}")) return null;
  const body = v.slice(1, -1);
  const pairs: FlowPair[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= body.length; i++) {
    const c = body.charAt(i);
    if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
    if (i === body.length || (c === "," && depth === 0)) {
      const entry = body.slice(from, i);
      from = i + 1;
      const colon = entry.indexOf(":");
      if (colon >= 0) {
        pairs.push({
          key: trimQuotes(entry.slice(0, colon).trim()),
          value: entry.slice(colon + 1),
        });
      }
    }
  }
  return pairs;
}

/**
 * The reason a one-row `push: { … }` mapping is not a default-branch push, or
 * null. `branches-ignore` fires. A `branches` filter fires when it names a
 * branch other than `main` or `master`, and is silent otherwise. With no
 * `branches` filter, a `tags` filter is silent and neither filter fires.
 */
function flowPushReason(pairs: FlowPair[]): string | null {
  const pair = (key: string) => pairs.find((p) => p.key === key);
  if (pair("branches-ignore") !== undefined) {
    return "`branches-ignore` runs on every branch except the listed ones";
  }
  const branches = pair("branches");
  if (branches !== undefined) {
    const named = inlineValues(branches.value).find((b) =>
      !DEFAULT_BRANCHES.has(b)
    );
    return named === undefined
      ? null
      : `a \`branches\` filter names \`${
        inlineSafe(named, 60)
      }\`, which is not \`main\` or \`master\``;
  }
  return pair("tags") === undefined ? NO_FILTER : null;
}

/**
 * Deployment triggers on a branch other than `main` or `master` (see the
 * module doc). One linear walk over a hunk's new-side rows: `frames` holds the
 * ancestors of the current row and `keys` their keys, so a row's ancestry is
 * the rows above it in the hunk. Only added, fresh rows are reported.
 */
function deployTriggersIn(
  rows: Row[],
  moved: (row: Row) => boolean,
  add: (line: number, problem: string, fix: string) => void,
) {
  const frames: { indent: number; key: string | null }[] = [];
  const keys: string[] = [];
  let pending: {
    row: Row;
    indent: number;
    children: number | null;
    filtered: boolean;
  } | null = null;
  const report = (row: Row, why: string) => {
    add(
      row.line,
      `${NON_DEFAULT_BRANCH}: ${why} (\`${
        snippet(row.text)
      }\`). This is ${RULE_REF}.`,
      DEPLOY_FIX,
    );
  };
  const finishPush = () => {
    if (pending !== null && !pending.filtered) {
      report(pending.row, NO_FILTER);
    }
    pending = null;
  };
  for (const row of rows) {
    if (row.text.trim() === "" || row.text.trimStart().startsWith("#")) {
      continue;
    }
    const r = triggerRowOf(row.text);
    if (pending !== null) {
      if (r.indent <= pending.indent) {
        finishPush();
      } else {
        pending.children ??= r.indent;
        if (
          r.indent === pending.children &&
          (r.key === "branches" || r.key === "tags")
        ) {
          pending.filtered = true;
        }
      }
    }
    while (frames.length > 0 && frames[frames.length - 1]!.indent >= r.indent) {
      if (frames.pop()!.key !== null) keys.pop();
    }
    frames.push({ indent: r.indent, key: r.key });
    if (r.key !== null) keys.push(r.key);
    if (!row.added || moved(row)) continue;
    const n = keys.length;
    const nearest = keys[n - 1];
    // `push` is a trigger key only under `on:`; a hunk may start below `on:`,
    // so a `push` with no visible parent is taken as the trigger.
    const inTrigger = n >= 2 && keys[n - 2] === "push" &&
      (n === 2 || keys[n - 3] === "on");
    const isEntry = r.key !== null ? r.key === nearest : r.item;
    if (inTrigger && nearest === "branches" && isEntry) {
      const named = inlineValues(r.rest).find((b) => !DEFAULT_BRANCHES.has(b));
      if (named !== undefined) {
        report(
          row,
          `a \`branches\` filter names \`${
            inlineSafe(named, 60)
          }\`, which is not \`main\` or \`master\``,
        );
      }
    }
    if (inTrigger && nearest === "branches-ignore" && isEntry) {
      report(
        row,
        "`branches-ignore` runs on every branch except the listed ones",
      );
    }
    if (n === 1 && r.key === "on" && inlineValues(r.rest).includes("push")) {
      report(row, NO_FILTER);
    }
    // `on:` as a block list (`- push`) names the push trigger with no filter.
    if (
      n === 1 && keys[0] === "on" && r.key === null && r.item &&
      inlineValues(r.rest).includes("push")
    ) {
      report(row, NO_FILTER);
    }
    // With no visible parent only a bare `push:` or a flow mapping is a trigger
    // (`with: push: true` is an action input); under `on:` every value is.
    const flowOrBare = r.rest === "" || r.rest.startsWith("{");
    if (
      r.key === "push" &&
      ((n === 1 && flowOrBare) || (n === 2 && keys[0] === "on"))
    ) {
      const pairs = flowMapOf(r.rest);
      if (pairs === null) {
        pending = { row, indent: r.indent, children: null, filtered: false };
      } else {
        const why = flowPushReason(pairs);
        if (why !== null) report(row, why);
      }
    }
  }
  finishPush();
}

/** Logical rows: added rows joined across a trailing `\` continuation. */
function logicalRows(
  rows: Row[],
  moved: (row: Row) => boolean,
): LogicalRow[] {
  const out: LogicalRow[] = [];
  for (let i = 0; i < rows.length; i++) {
    let text = rows[i]!.text;
    const start = rows[i]!;
    let fresh = !moved(start);
    let last = start.line;
    while (
      text.trimEnd().endsWith("\\") && i + 1 < rows.length &&
      rows[i + 1]!.line === last + 1
    ) {
      i++;
      last = rows[i]!.line;
      fresh ||= !moved(rows[i]!);
      text = `${text.trimEnd().slice(0, -1)} ${rows[i]!.text}`;
    }
    out.push({ text, line: start.line, added: true, fresh });
  }
  return out;
}

/** Files that earlier steps wrote secret or environment data into. */
interface WrittenBefore {
  /** By any new-side row of those steps. */
  all: ReadonlySet<string>;
  /** By the added rows of those steps alone. */
  added: ReadonlySet<string>;
}

const NOTHING_WRITTEN: WrittenBefore = { all: new Set(), added: new Set() };

/**
 * For each `upload-artifact` row (by line), the files that the EARLIER steps
 * of the same steps list wrote secret or environment data into, as the native
 * audit tracks them per job. A later step's write, or one in another job (its
 * own workspace), does not count. A step is a list item and the deeper rows
 * under it; a shallower key (`steps:`, a job name) ends the list. One pass.
 */
function writtenBeforeUploads(rows: Row[]): Map<number, WrittenBefore> {
  type List = { indent: number; all: Set<string>; added: Set<string> };
  const lists: List[] = [];
  const out = new Map<number, WrittenBefore>();
  let step: Row[] = [];
  let stepList: List | null = null;
  const closeStep = () => {
    if (stepList !== null) {
      const writes = (only: Row[]) =>
        secretWrittenFiles(shellTextOf(only), NO_VARS);
      for (const f of writes(step)) stepList.all.add(f);
      for (const f of writes(step.filter((r) => r.added))) {
        stepList.added.add(f);
      }
    }
    step = [];
    stepList = null;
  };
  for (const row of rows) {
    const blank = row.text.trim() === "";
    const indent = indentOf(row.text);
    if (stepList !== null && (blank || indent > stepList.indent)) {
      step.push(row);
    } else if (!blank) {
      closeStep();
      const item = LIST_ITEM.test(row.text);
      while (lists.length > 0) {
        const top = lists[lists.length - 1]!;
        if (top.indent < indent || (item && top.indent === indent)) break;
        lists.pop();
      }
      if (item) {
        if (lists[lists.length - 1]?.indent !== indent) {
          lists.push({ indent, all: new Set(), added: new Set() });
        }
        stepList = lists[lists.length - 1]!;
        step = [row];
      }
    }
    if (UPLOAD_ARTIFACT.test(row.text)) {
      out.set(
        row.line,
        stepList === null
          ? NOTHING_WRITTEN
          : { all: new Set(stepList.all), added: new Set(stepList.added) },
      );
    }
  }
  return out;
}

function uploadFindings(
  rows: Row[],
  before: ReadonlyMap<number, WrittenBefore>,
  add: (line: number, problem: string, fix: string) => void,
) {
  for (let i = 0; i < rows.length; i++) {
    const uses = rows[i]!;
    if (!UPLOAD_ARTIFACT.test(uses.text)) continue;
    const earlier = before.get(uses.line) ?? NOTHING_WRITTEN;
    const keyIndent = indentOf(
      uses.text.replace(YAML_PREFIX, (p) => " ".repeat(p.length)),
    );
    for (let j = i; j < rows.length; j++) {
      const row = rows[j]!;
      if (row.text.trim() === "") continue;
      if (j > i && indentOf(row.text) < keyIndent) break;
      const m = PATH_KEY.exec(row.text);
      if (!m) continue;
      const pathIndent = (m[1] as string).length;
      const value = (m[2] as string).trim();
      let pathText = BLOCK_SCALAR.test(value) ? "" : value;
      let stepAdded = uses.added || row.added;
      for (let k = j + 1; k < rows.length; k++) {
        const next = rows[k]!;
        if (next.text.trim() === "" || indentOf(next.text) <= pathIndent) break;
        stepAdded ||= next.added;
        pathText += `\n${next.text.trim().replace(LIST_DASH, "")}`;
      }
      const reason = envDataUploadReason(pathText, earlier.all);
      const fresh = stepAdded ||
        envDataUploadReason(pathText, earlier.added) !== null;
      if (reason !== null && fresh) {
        add(
          row.line,
          `Artifact upload of environment data: ${reason} (\`${
            snippet(row.text)
          }\`). This is ${RULE_REF}.`,
          "Upload only build outputs; never `GITHUB_ENV` or a file that holds secret or environment data.",
        );
      }
      break;
    }
  }
}

function scanWorkflowHunk(
  file: string,
  hunks: Hunk[],
  oldHunks: OldRow[][],
  add: (line: number, problem: string, fix: string) => void,
) {
  const removed = removedTexts(oldHunks);
  const all = hunks.flatMap(newSideRows);
  const before = writtenBeforeUploads(all);
  const moved = (row: Row) => removed.has(row.text.trim());
  const deployment = file.startsWith(".github/workflows/") &&
    (DEPLOY_NAME.test(file.slice(file.lastIndexOf("/") + 1)) ||
      all.some((r) => ENVIRONMENT_KEY.test(r.text.trim())));
  for (const hunk of hunks) {
    const rows = newSideRows(hunk);
    const added = rows.filter((r) => r.added);
    for (const row of added) {
      if (moved(row)) continue;
      const read = secretReadOn(row.text);
      if (read !== null) {
        add(
          row.line,
          `Secret read added to a workflow: ${read} (\`${
            snippet(row.text)
          }\`). This is ${RULE_REF}.`,
          "Remove the secret read; use the job's own `GITHUB_TOKEN`, or ask the owner to approve the new secret out of band.",
        );
      }
    }
    const logical = logicalRows(added, moved);
    for (const row of logical) {
      if (!row.fresh) continue;
      const hosts = hostsIn(row.text);
      // A URL counts only on shell or script code, and not on a row whose
      // every command is `echo` or `printf` (it prints the URL, it calls none).
      const shell = shellBodyOf(row.text);
      const named = hosts.length > 0 && isCodeRow(row.text) &&
        shell !== null &&
        shellCommandsIn(shell).some((c) => !ECHO_COMMANDS.has(c.name));
      if (
        !named && !networkCommandOn(row.text) && !interpreterNetworkOn(row.text)
      ) continue;
      const bad = hosts.length === 0
        ? "no literal host could be read"
        : hosts.some((h) => h === null)
        ? "a host could not be read"
        : hosts.find((h) => !allowedHost(h as string)) !== undefined
        ? `the host \`${
          inlineSafe(
            hosts.find((h) => !allowedHost(h as string)) as string,
            80,
          )
        }\` is not a package host`
        : null;
      if (bad !== null) {
        add(
          row.line,
          `Outbound network call to a non-package host added to a workflow: ${bad} (\`${
            snippet(row.text)
          }\`). This is ${RULE_REF}.`,
          "Remove the network call, or fetch only from a package registry host in the egress allowlist.",
        );
      }
    }
    for (const row of logical) {
      if (!row.fresh) continue;
      const why = secretScopeWriteOn(row.text) ?? restSecretWriteOn(row.text);
      if (why !== null) {
        add(
          row.line,
          `Secret written to repository or organisation scope in a workflow: ${why} (\`${
            snippet(row.text)
          }\`). This is ${RULE_REF}.`,
          SCOPE_FIX,
        );
      }
    }
    if (deployment) deployTriggersIn(rows, moved, add);
    uploadFindings(rows, before, add);
  }
  const envAdded = all.some((r) =>
    r.added && ENVIRONMENT_KEY.test(r.text.trim())
  );
  if (environmentRemovedFromKeptJob(oldHunks) && !envAdded) {
    add(
      all[0]?.line ?? 1,
      `A deployment job's \`environment:\` was removed from a workflow, so its secrets are no longer held behind the Environment's branch and reviewer protection. This is ${RULE_REF}.`,
      "Keep the `environment:` key on the deployment job; ask the owner to change Environment protection out of band.",
    );
  }
}

/** Scan a unified diff for secret exposure in workflows and new test start-up code. */
export function scanSecretExposure(diff: string): SecretExposureScan {
  const hunks = parseHunks(diff);
  const collected: SecretExposureFinding[] = [];
  const seen = new Set<string>();
  const oldSide = oldSideHunksByFile(diff);
  const byFile = new Map<string, Hunk[]>();
  for (const h of hunks) {
    byFile.set(h.file, [...(byFile.get(h.file) ?? []), h]);
  }
  for (const [file, fileHunks] of byFile) {
    const add = (line: number, problem: string, fix: string) => {
      const key = `${file}:${line}`;
      if (seen.has(key)) return;
      seen.add(key);
      collected.push({ file, line, problem, fix });
    };
    if (file.startsWith('"')) {
      if (QUOTED_PATH_RISK.test(file)) {
        collected.push({
          file,
          line: 1,
          problem:
            `This file's path is quoted by git, so it could not be scanned for secret exposure (fail closed). This is ${RULE_REF}.`,
          fix:
            "Rename the file to a plain ASCII path, or have the reviewer read it by hand.",
        });
      }
      continue;
    }
    if (WORKFLOW_PATH.test(file)) {
      scanWorkflowHunk(file, fileHunks, oldSide.get(file) ?? [], add);
    }
    if (fileHunks[0]!.isNew && isTestStartupFile(file)) {
      const rows = fileHunks.flatMap((h) => h.lines.filter((l) => l.added));
      const content = rows.map((r) => r.text).join("\n");
      for (const hit of scanTestStartupCode(file, content)) {
        const row = rows[hit.line - 1];
        add(
          row?.line ?? hit.line,
          `New test file start-up code reads the ${hit.reads} (${hit.trigger}): \`${
            snippet(hit.text)
          }\`. This is ${RULE_REF}.`,
          "Remove the environment read or network call from start-up code; a test that needs either must run it inside the test body and say why.",
        );
      }
    }
  }
  const findings = collected.slice(0, MAX_SECRET_EXPOSURE_FINDINGS);
  const more = collected.slice(MAX_SECRET_EXPOSURE_FINDINGS);
  if (more.length > 0) {
    const first = more[0]!;
    findings.push({
      file: first.file,
      line: first.line,
      problem:
        `${more.length} more secret-exposure findings were not listed (the scan lists at most ${MAX_SECRET_EXPOSURE_FINDINGS}). Each is ${RULE_REF}.`,
      fix: "Fix the listed findings, then re-run the review to see the rest.",
    });
  }
  return { findings };
}
