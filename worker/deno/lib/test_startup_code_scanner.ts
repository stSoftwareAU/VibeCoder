/**
 * Deterministic definition of "test start-up code" for the supply-chain
 * detection check `SCD-TEST-STARTUP` (Issue #5863).
 *
 * Start-up code is code that runs automatically when a test binary or
 * package loads, before any individual test is selected: a Go `init()` in a
 * `_test.go` file, Python `conftest.py` / test-module import-time
 * statements, and JS/TS test setup files. A payload hidden there executes
 * inside every existing test job, so a recognised environment read or
 * network call in such code is the signal this scanner reports.
 *
 * Recognised forms (the scanner reports these, not every conceivable read):
 * - Go environment: `os.Getenv`, `os.LookupEnv`, `os.Environ`, the `syscall`
 *   equivalents, and a `/proc/self/environ` path.
 * - Go network: `http.Get` / `Post` / `PostForm` / `Head` / `NewRequest` /
 *   `DefaultClient`, an `http.Client` literal, `net.Dial`, `tls.Dial`, and
 *   `exec.Command` whose first arguments name `curl`, `wget`, `nc`, `sh` or
 *   `bash`.
 * - Python environment: `os.environ`, `os.environb`, `os.getenv`, and a bare
 *   `getenv(`, `environ[` or `environ.get(` (after `from os import ...`).
 * - Python network: `urllib.request`, `urlopen(`, `requests.get` / `post` /
 *   `put` / `patch` / `request`, `http.client`, `socket.`, `httpx.`, and a
 *   `subprocess` call naming `curl` or `wget`.
 * - JS/TS environment: `process.env` (except a pure assignment such as
 *   `process.env.TZ = "UTC"`), `const { env } = process`, `Deno.env.get`,
 *   `Deno.env.toObject`, and `Bun.env`.
 * - JS/TS network: `fetch(`, `https.request` / `http.get`, `net.connect`,
 *   `XMLHttpRequest`, `axios`, and an `exec` / `spawn` call naming `curl` or
 *   `wget`.
 *
 * Load time, not file text: Python `def` bodies and JS/TS function bodies that
 * are only declared are deferred until called, so a recognised read inside
 * one is not start-up code. A `def` header (default arguments, annotations)
 * runs at import, so it is scanned unless the def is nested in another def.
 * A Python `class` body runs when the class statement runs (at import), so it
 * is scanned; a `def` nested in it is not. In a JS/TS setup file a function is
 * treated as never run when it is a declaration, a method, a function or arrow
 * assigned to a variable or property, or the callback of `test` / `it` /
 * `bench`, and nothing at load time names it (a call, a method call, or a
 * reference other than a bare argument of `test` / `it` / `bench`, which only
 * registers it). A function passed to any other call (`.then`,
 * `forEach`, `beforeAll`), called on the spot, exported as the default or as
 * `module.exports`, or named `setup` / `teardown` / `globalSetup` (a runner
 * entry point) runs at load and is scanned. A chain of calls that does not
 * settle within a fixed bound is scanned whole (fail closed).
 *
 * Before matching, comments are removed and string-literal contents are
 * blanked, so a call named only in a comment or a string is not reported.
 * Interpolations (`${...}` in JS templates, `{...}` in Python f-strings)
 * stay as code. Process-spawn arguments and the `/proc/self/environ` path
 * are literals by nature, so those checks read the comment-free text with
 * strings intact, starting at the spawn call itself. Python lines are split
 * on `;` and each statement is judged on its own; only a pure `import` /
 * `from` statement is skipped.
 *
 * The scan is linear and line-based. Every regular expression avoids
 * overlapping quantifiers so hostile input cannot trigger catastrophic
 * backtracking.
 */

export interface TestStartupHit {
  line: number;
  trigger: "go-init" | "python-import-time" | "js-setup-file";
  reads: "environment" | "network";
  text: string;
}

type Trigger = TestStartupHit["trigger"];

const JS_EXT = "(?:js|ts|mjs|cjs|jsx|tsx|mts|cts)";
const JS_SETUP_BASENAME = new RegExp(
  "^(?:setupTests|setup-tests|jest\\.setup|jest-setup|jest\\.global-setup|" +
    "vitest\\.setup|vitest-setup|global-setup|globalSetup|test-setup|" +
    `test\\.setup)\\.${JS_EXT}$`,
);
const JS_SETUP_DIR = new RegExp(`(?:^|/)tests?/setup\\.${JS_EXT}$`);

const GO_INIT_HEADER = /^\s*func\s+init\s*\(\s*\)/;
const GO_ENV = /\b(?:os|syscall)\.(?:Getenv|LookupEnv|Environ)\b/;
const GO_PROC_ENVIRON = /\/proc\/self\/environ/;
const GO_NET =
  /\bhttp\.(?:Get|Post|PostForm|Head|NewRequest|DefaultClient)\b|&http\.Client\b|\bhttp\.Client\{|\bnet\.Dial(?:Timeout)?\(|\btls\.Dial\(/;
const GO_EXEC = /\bexec\.Command(?:Context)?\(/;
const GO_EXEC_TARGET =
  /["`](?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:curl|wget|nc|sh|bash)["`]/;

const PY_ENV = /\bos\.(?:environ|getenv|environb)\b/;
const PY_ENV_BARE = /(?<![\w.])(?:getenv\(|environ(?:\[|\.get\())/;
const PY_NET =
  /\burllib\.request\b|\burlopen\(|\brequests\.(?:get|post|put|patch|request)\(|\bhttp\.client\b|(?<![\w.])socket\.|\bhttpx\./;
const PY_SUBPROCESS = /\bsubprocess\.\w+\(/;
const PY_FETCH_TOOL = /\b(?:curl|wget)\b/;
const PY_DEF_HEADER = /^(?:async\s+def|def)\b/;
const PY_IMPORT = /^(?:import|from)\s/;

const JS_ENV = /\bprocess\.env\b|\bDeno\.env\.(?:get|toObject)\b|\bBun\.env\b/;
const JS_ENV_ASSIGN =
  /^\s*process\.env(?:\.\w+|\["[^"\n]*"\]|\['[^'\n]*'\])\s*=(?!=)/;
const JS_ENV_DESTRUCTURE = /\{([^{}\n]*)\}\s*=\s*process\b(?![\w$.])/;
const JS_ENV_KEY = /(?:^|,)\s*env\b/;
const JS_NET =
  /(?<![\w$.])fetch\(|\bglobalThis\.fetch\(|\bhttps?\.(?:request|get)\(|\bnet\.(?:connect|createConnection)\(|\bXMLHttpRequest\b|\baxios\b/;
const JS_EXEC = /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\(/;

function basename(path: string): string {
  const normalised = path.replaceAll("\\", "/");
  return normalised.slice(normalised.lastIndexOf("/") + 1);
}

function isGoTestFile(path: string): boolean {
  return path.endsWith("_test.go");
}

function isPythonTestFile(path: string): boolean {
  const base = basename(path);
  return base === "conftest.py" || /^test_[^/]*\.py$/.test(base) ||
    base.endsWith("_test.py");
}

function isJsSetupFile(path: string): boolean {
  const normalised = path.replaceAll("\\", "/");
  return JS_SETUP_BASENAME.test(basename(normalised)) ||
    JS_SETUP_DIR.test(normalised);
}

/** True when the path is a file whose start-up code this scanner defines. */
export function isTestStartupFile(path: string): boolean {
  return isGoTestFile(path) || isPythonTestFile(path) || isJsSetupFile(path);
}

function hit(
  lineIndex: number,
  trigger: Trigger,
  reads: TestStartupHit["reads"],
  line: string,
): TestStartupHit {
  return { line: lineIndex + 1, trigger, reads, text: line.trim() };
}

/** Marks which lines (0-based) sit inside a `func init()` body. */
function goInitBodyLines(lines: string[]): boolean[] {
  const inBody: boolean[] = new Array(lines.length).fill(false);
  let depth = 0;
  let inBlockComment = false;
  let inRawString = false;
  let armed = false;
  let initTarget = -1; // depth at which the init body closes; -1 when outside
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (
      !inBlockComment && !inRawString && initTarget < 0 &&
      GO_INIT_HEADER.test(line)
    ) {
      armed = true;
    }
    if (initTarget >= 0) inBody[i] = true;
    let quote = "";
    for (let c = 0; c < line.length; c++) {
      const ch = line[c] ?? "";
      const next = line[c + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          c++;
        }
        continue;
      }
      if (inRawString) {
        if (ch === "`") inRawString = false;
        continue;
      }
      if (quote) {
        if (ch === "\\") c++;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        c++;
      } else if (ch === "`") inRawString = true;
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "{") {
        if (armed && initTarget < 0) {
          armed = false;
          initTarget = depth;
        }
        depth++;
        if (initTarget >= 0) inBody[i] = true;
      } else if (ch === "}") {
        depth--;
        if (initTarget >= 0 && depth === initTarget) initTarget = -1;
      }
    }
  }
  return inBody;
}

/**
 * Per-line views of C-like source (Go, JS/TS), each the same length as the
 * original line so match offsets carry across: `code` has comments and
 * string-literal contents blanked; `keep` has only comments blanked.
 */
interface MaskedLines {
  code: string[];
  keep: string[];
}

/**
 * Blank comments and string-literal contents. Block comments and backtick
 * strings carry across lines. With `interpolate` (JS/TS), backslash escapes
 * apply inside backticks and `${...}` inside a template stays code.
 */
function maskCLike(lines: string[], interpolate: boolean): MaskedLines {
  const code: string[] = [];
  const keep: string[] = [];
  let blockComment = false;
  // -1 = inside a backtick string; n >= 0 = brace depth inside `${...}`
  const frames: number[] = [];
  for (const line of lines) {
    let c = "";
    let k = "";
    let quote = "";
    for (let i = 0; i < line.length; i++) {
      const ch = line[i] ?? "";
      const next = line[i + 1] ?? "";
      const top = frames[frames.length - 1];
      if (blockComment) {
        if (ch === "*" && next === "/") {
          blockComment = false;
          i++;
          c += "  ";
          k += "  ";
        } else {
          c += " ";
          k += " ";
        }
        continue;
      }
      if (quote || top === -1) {
        if (ch === "\\" && (quote || interpolate)) {
          const pair = line.slice(i, i + 2);
          c += " ".repeat(pair.length);
          k += pair;
          i++;
        } else if (ch === (quote || "`")) {
          if (quote) quote = "";
          else frames.pop();
          c += ch;
          k += ch;
        } else if (!quote && interpolate && ch === "$" && next === "{") {
          frames.push(0);
          i++;
          c += "${";
          k += "${";
        } else {
          c += " ";
          k += ch;
        }
        continue;
      }
      if (ch === "/" && next === "/") {
        const rest = " ".repeat(line.length - i);
        c += rest;
        k += rest;
        break;
      }
      if (ch === "/" && next === "*") {
        blockComment = true;
        i++;
        c += "  ";
        k += "  ";
        continue;
      }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "`") frames.push(-1);
      else if (top !== undefined && top >= 0) {
        if (ch === "{") frames[frames.length - 1] = top + 1;
        else if (ch === "}") {
          if (top === 0) frames.pop();
          else frames[frames.length - 1] = top - 1;
        }
      }
      c += ch;
      k += ch;
    }
    code.push(c);
    keep.push(k);
  }
  return { code, keep };
}

function scanGo(content: string): TestStartupHit[] {
  const lines = content.split("\n");
  const inBody = goInitBodyLines(lines);
  const { code, keep } = maskCLike(lines, false);
  const hits: TestStartupHit[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!inBody[i]) continue;
    const line = lines[i] ?? "";
    const masked = code[i] ?? "";
    const kept = keep[i] ?? "";
    if (GO_ENV.test(masked) || GO_PROC_ENVIRON.test(kept)) {
      hits.push(hit(i, "go-init", "environment", line));
    }
    let network = GO_NET.test(masked);
    const exec = network ? null : GO_EXEC.exec(masked);
    if (exec) {
      const window = [
        kept.slice(exec.index),
        keep[i + 1] ?? "",
        keep[i + 2] ?? "",
      ].join(" ");
      network = GO_EXEC_TARGET.test(window);
    }
    if (network) hits.push(hit(i, "go-init", "network", line));
  }
  return hits;
}

interface PythonMaskedLine {
  code: string;
  keep: string;
  /** The triple-quote delimiter left open at the end of the line, or "". */
  openTriple: string;
}

const PY_STRING_PREFIX = "rRbBfFuU";

function isWordChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") || ch === "_";
}

/**
 * Blank the `#` comment and string-literal contents of one Python line,
 * keeping the length. f-string `{...}` interpolations stay code.
 */
function maskPython(line: string): PythonMaskedLine {
  let c = "";
  let k = "";
  let quote = "";
  let fstring = false;
  let interp = 0;
  let innerQuote = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    const next = line[i + 1] ?? "";
    if (quote && interp > 0) {
      if (innerQuote) {
        if (ch === "\\") {
          const pair = line.slice(i, i + 2);
          c += " ".repeat(pair.length);
          k += pair;
          i++;
          continue;
        }
        if (ch === innerQuote) {
          innerQuote = "";
          c += ch;
        } else c += " ";
        k += ch;
        continue;
      }
      if (ch === '"' || ch === "'") innerQuote = ch;
      else if (ch === "{") interp++;
      else if (ch === "}") interp--;
      c += ch;
      k += ch;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        const pair = line.slice(i, i + 2);
        c += " ".repeat(pair.length);
        k += pair;
        i++;
      } else if (line.startsWith(quote, i)) {
        c += quote;
        k += quote;
        i += quote.length - 1;
        quote = "";
      } else if (fstring && ch === "{" && next !== "{") {
        interp = 1;
        c += ch;
        k += ch;
      } else if (fstring && ch === "{") {
        c += "  ";
        k += "{{";
        i++;
      } else {
        c += " ";
        k += ch;
      }
      continue;
    }
    if (ch === "#") {
      const rest = " ".repeat(line.length - i);
      c += rest;
      k += rest;
      break;
    }
    if (ch === '"' || ch === "'") {
      const triple = ch.repeat(3);
      quote = line.startsWith(triple, i) ? triple : ch;
      let j = i - 1;
      while (j >= 0 && PY_STRING_PREFIX.includes(line[j] ?? "")) j--;
      const prefix = line.slice(j + 1, i);
      fstring = (prefix.includes("f") || prefix.includes("F")) &&
        (j < 0 || !isWordChar(line[j] ?? ""));
      c += quote;
      k += quote;
      i += quote.length - 1;
      continue;
    }
    c += ch;
    k += ch;
  }
  return { code: c, keep: k, openTriple: quote.length === 3 ? quote : "" };
}

function scanPython(content: string): TestStartupHit[] {
  const lines = content.split("\n");
  const hits: TestStartupHit[] = [];
  // Indents of enclosing def headers. A function body is deferred until it is
  // called; a class body runs when the class statement runs, so a class does
  // not defer its statements (a def nested in it still does).
  const defIndents: number[] = [];
  let parenDepth = 0;
  let tripleDelimiter = "";
  // A def header (`def f(a=...) -> T:`) runs where the def statement runs, so
  // it is judged as code of the enclosing scope; only its body is deferred.
  let inHeader = false;
  let headerNested = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (tripleDelimiter) {
      if (trimmed.includes(tripleDelimiter)) tripleDelimiter = "";
      continue;
    }
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const continuation = parenDepth > 0 || inHeader;
    if (!continuation) {
      const indent = line.length - line.trimStart().length;
      while (
        defIndents.length > 0 &&
        (defIndents[defIndents.length - 1] ?? 0) >= indent
      ) defIndents.pop();
      if (PY_DEF_HEADER.test(trimmed)) {
        headerNested = defIndents.length > 0;
        defIndents.push(indent);
        inHeader = true;
      }
    }
    const onHeader = inHeader;
    const { code, keep, openTriple } = maskPython(line);
    // The judged text ends at the header's `:` (at bracket depth 0) when the
    // header closes on this line; anything after it is the def's body.
    let judged = code.length;
    for (let c = 0; c < code.length; c++) {
      const ch = code[c] ?? "";
      if (ch === "(" || ch === "[" || ch === "{") parenDepth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === ":" && inHeader && parenDepth === 0) {
        inHeader = false;
        judged = c + 1;
      }
    }
    if (openTriple) tripleDelimiter = openTriple;
    if (onHeader ? headerNested : defIndents.length > 0) continue;
    const scanned = code.slice(0, judged);
    let environment = false;
    let network = false;
    let start = 0;
    while (start <= scanned.length) {
      const semicolon = scanned.indexOf(";", start);
      const end = semicolon < 0 ? scanned.length : semicolon;
      const statement = scanned.slice(start, end);
      start = end + 1;
      if (PY_IMPORT.test(statement.trimStart())) continue;
      environment ||= PY_ENV.test(statement) || PY_ENV_BARE.test(statement);
      const subprocess = PY_SUBPROCESS.exec(statement);
      network ||= PY_NET.test(statement) ||
        (subprocess !== null &&
          PY_FETCH_TOOL.test(
            keep.slice(end - statement.length + subprocess.index, end),
          ));
    }
    if (environment) {
      hits.push(hit(i, "python-import-time", "environment", line));
    }
    if (network) hits.push(hit(i, "python-import-time", "network", line));
  }
  return hits;
}

// ---- JS/TS: functions that are declared but not run at load time ----------

const JS_WORD_CHAR = /[\w$]/;
const JS_CONTROL_WORDS: ReadonlySet<string> = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "with",
  "return",
  "typeof",
  "await",
  "yield",
  "new",
  "else",
  "do",
  "in",
  "of",
  "void",
  "delete",
  "throw",
  "case",
]);
/** Calls whose function argument runs only when a test is selected. */
const JS_TEST_CALLEES: ReadonlySet<string> = new Set(["test", "it", "bench"]);
const JS_CALLEE_MODIFIERS: ReadonlySet<string> = new Set([
  "skip",
  "only",
  "concurrent",
  "todo",
  "fails",
  "failing",
  "sequential",
]);
/** Functions a test runner calls by itself when it loads a setup file. */
const JS_ENTRY_NAMES: ReadonlySet<string> = new Set([
  "setup",
  "teardown",
  "globalSetup",
  "globalTeardown",
  "mochaGlobalSetup",
  "mochaGlobalTeardown",
]);
const JS_RETURN_TYPE = /^\s*:\s*[\w$.<>[\]|&,\s]*$/;
const JS_IDENTIFIER = /[\w$]+/g;

interface JsFunction {
  /** Name the function is declared or assigned under, or "". */
  name: string;
  /** Position of that name's declaration, or -1 when unnamed. */
  declAt: number;
  /** Half-open body range in the joined source. */
  bodyStart: number;
  bodyEnd: number;
}

/** A name a function is bound to, with the position of that name token. */
interface Binding {
  name: string;
  at: number;
}
const NO_BINDING: Binding = { name: "", at: -1 };

/** The word ending at `end` (skipping whitespace before it), or "". */
function wordBefore(
  text: string,
  end: number,
): { word: string; start: number } {
  let e = end;
  while (e > 0 && /\s/.test(text[e - 1] ?? "")) e--;
  let b = e;
  while (b > 0 && JS_WORD_CHAR.test(text[b - 1] ?? "")) b--;
  return { word: text.slice(b, e), start: b };
}

/** Index of the last non-space character before `end`, or -1. */
function prevSignificant(text: string, end: number): number {
  let e = end - 1;
  while (e >= 0 && /\s/.test(text[e] ?? "")) e--;
  return e;
}

/** The callee name before the `(` at `open`, skipping `.skip` / `.only` style modifiers. */
function calleeOf(text: string, open: number): string {
  let at = open;
  let w = wordBefore(text, at);
  while (JS_CALLEE_MODIFIERS.has(w.word) && text[w.start - 1] === ".") {
    at = w.start - 1;
    w = wordBefore(text, at);
  }
  return w.word;
}

/**
 * Find function bodies that are declared but not run when the file loads: a
 * function declaration, a method, a function or arrow assigned to a variable
 * or property, and the function given to `test` / `it`. A function passed to
 * any other call (`.then(() => ...)`, `beforeAll(...)`, `forEach`), called on
 * the spot, named by load-time code (see `blankDeferred`), or a runner entry
 * point (`module.exports = ...`, `export default`, `setup`, `globalSetup`)
 * runs at load. Reads `masked` source (comments and strings blanked).
 */
function deferredFunctions(masked: string): JsFunction[] {
  const found: JsFunction[] = [];
  const closeToOpen = new Map<number, number>();
  const parens: number[] = [];
  const braces: { fn: JsFunction | null; parenBase: number }[] = [];
  let exprArrowEnd = -1;

  /** Open index of the `(` whose `)` ends the head before `end`, or -1. */
  const headParen = (end: number): number => {
    const q = prevSignificant(masked, end);
    if (masked[q] === ")") return closeToOpen.get(q) ?? -1;
    // A TypeScript return type: `(...): Type`
    const window = masked.slice(Math.max(0, end - 200), end);
    const close = window.lastIndexOf(")");
    if (close < 0 || !JS_RETURN_TYPE.test(window.slice(close + 1))) return -1;
    return closeToOpen.get(Math.max(0, end - 200) + close) ?? -1;
  };

  const enclosingCallee = (): string => {
    const base = braces[braces.length - 1]?.parenBase ?? 0;
    if (parens.length <= base) return "";
    return calleeOf(masked, parens[parens.length - 1] ?? 0);
  };

  /** Whether a function with this head runs only when called later. */
  const isDeferred = (headStart: number, name: string): boolean => {
    if (JS_ENTRY_NAMES.has(name)) return false;
    let q = prevSignificant(masked, headStart);
    const async = wordBefore(masked, q + 1);
    if (async.word === "async") q = prevSignificant(masked, async.start);
    const ch = masked[q] ?? "";
    if (q < 0 || ch === ";" || ch === "}" || ch === "{" || ch === ":") {
      return true;
    }
    if (ch === "=" && masked[q - 1] !== "=" && masked[q + 1] !== ">") {
      const target = wordBefore(masked, q);
      const owner = masked[target.start - 1] === "."
        ? wordBefore(masked, target.start - 1).word
        : "";
      return !(target.word === "exports" && owner === "module");
    }
    if (ch === "(" || ch === ",") return JS_TEST_CALLEES.has(enclosingCallee());
    const word = wordBefore(masked, q + 1).word;
    return word === "export";
  };

  /** The name a function expression is bound to (`f = async ...`, `k: ...`). */
  const assignedName = (headStart: number): Binding => {
    let q = prevSignificant(masked, headStart);
    const async = wordBefore(masked, q + 1);
    if (async.word === "async") q = prevSignificant(masked, async.start);
    const bound = (masked[q] === "=" && masked[q + 1] !== ">") ||
      masked[q] === ":";
    if (!bound) return NO_BINDING;
    const target = wordBefore(masked, q);
    return target.word === ""
      ? NO_BINDING
      : { name: target.word, at: target.start };
  };

  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i] ?? "";
    if (ch === "(") parens.push(i);
    else if (ch === ")") {
      const open = parens.pop();
      if (open !== undefined) closeToOpen.set(i, open);
    } else if (ch === "=" && masked[i + 1] === ">" && masked[i - 1] !== "=") {
      let b = i + 2;
      while (/\s/.test(masked[b] ?? "")) b++;
      if (masked[b] === "{" || i < exprArrowEnd) {
        i++;
        continue;
      }
      // Expression-bodied arrow: its body runs to the end of the expression.
      const open = headParen(i);
      const head = open >= 0 ? open : wordBefore(masked, i).start;
      let depth = 0;
      let e = b;
      for (; e < masked.length; e++) {
        const c = masked[e] ?? "";
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && (c === ";" || c === "," || c === "\n")) break;
      }
      exprArrowEnd = e;
      const bound = assignedName(head);
      if (isDeferred(head, bound.name)) {
        found.push({
          name: bound.name,
          declAt: bound.at,
          bodyStart: b,
          bodyEnd: e,
        });
      }
      i++;
    } else if (ch === "{") {
      let fn: JsFunction | null = null;
      const q = prevSignificant(masked, i);
      let head = -1;
      let bound: Binding = NO_BINDING;
      let method = false;
      if (masked[q] === ">" && masked[q - 1] === "=") {
        const open = headParen(q - 1);
        head = open >= 0 ? open : wordBefore(masked, q - 1).start;
        bound = assignedName(head);
      } else {
        const open = headParen(i);
        if (open >= 0) {
          const w = wordBefore(masked, open);
          const before = wordBefore(masked, w.start);
          if (w.word === "function") {
            head = w.start;
            bound = assignedName(head);
          } else if (before.word === "function" && w.word !== "") {
            // A named expression's own name is in scope only inside it, so
            // load-time code names it by the binding it is assigned to.
            head = before.start;
            bound = assignedName(head);
            if (bound.name === "") bound = { name: w.word, at: w.start };
          } else if (w.word !== "" && !JS_CONTROL_WORDS.has(w.word)) {
            head = w.start;
            bound = { name: w.word, at: w.start };
            method = true;
          }
        }
      }
      if (head >= 0 && (method || isDeferred(head, bound.name))) {
        if (!method || !JS_ENTRY_NAMES.has(bound.name)) {
          // A method is reached as `obj.name()` or by reference, so it is
          // named like a function.
          fn = {
            name: bound.name,
            declAt: bound.at,
            bodyStart: i,
            bodyEnd: -1,
          };
        }
      }
      braces.push({ fn, parenBase: parens.length });
    } else if (ch === "}") {
      const frame = braces.pop();
      if (frame?.fn) {
        frame.fn.bodyEnd = i;
        // A function called on the spot (`(function () {...})()`) runs.
        let a = i + 1;
        while (/\s/.test(masked[a] ?? "")) a++;
        if (masked[a] === ")") {
          a++;
          while (/\s/.test(masked[a] ?? "")) a++;
        }
        if (masked[a] !== "(") found.push(frame.fn);
      }
    }
  }
  return found;
}

const MAX_DEFERRAL_ROUNDS = 8;

/**
 * The masked views with the bodies of never-run functions blanked (newlines
 * kept), so the load-time checks see only code that executes when the file
 * loads. A named function that load-time code names anywhere (a call, a
 * method call, or a reference) other than its own declaration runs, so its
 * body stays, except that a bare argument of `test` / `it` / `bench` (with
 * their modifiers) only registers the function and is not a mention; the rule
 * is applied again until it settles. A hostile chain that
 * does not settle within the bound keeps every body (fails closed).
 */
function blankDeferred(views: MaskedLines): MaskedLines {
  const code = views.code.join("\n");
  let deferred = deferredFunctions(code);
  const sites: { name: string; at: number }[] = [];
  // Open-paren stack, advanced to each identifier, to find its enclosing call.
  const open: number[] = [];
  let scanned = 0;
  for (const m of code.matchAll(JS_IDENTIFIER)) {
    const at = m.index ?? 0;
    for (; scanned < at; scanned++) {
      if (code[scanned] === "(") open.push(scanned);
      else if (code[scanned] === ")") open.pop();
    }
    if (wordBefore(code, at).word === "function") continue;
    // A bare argument of `test` / `it` / `bench` is registered, not run.
    const before = code[prevSignificant(code, at)];
    let after = at + m[0].length;
    while (/\s/.test(code[after] ?? "")) after++;
    const bare = (before === "(" || before === ",") &&
      (code[after] === "," || code[after] === ")");
    const callee = open.length > 0
      ? calleeOf(code, open[open.length - 1] ?? 0)
      : "";
    if (bare && JS_TEST_CALLEES.has(callee)) continue;
    sites.push({ name: m[0], at });
  }
  const markOf = (fns: JsFunction[]): Int32Array => {
    const mark = new Int32Array(code.length + 1);
    for (const f of fns) {
      mark[f.bodyStart] = (mark[f.bodyStart] ?? 0) + 1;
      mark[f.bodyEnd] = (mark[f.bodyEnd] ?? 0) - 1;
    }
    let run = 0;
    for (let i = 0; i < code.length; i++) {
      run += mark[i] ?? 0;
      mark[i] = run;
    }
    return mark;
  };
  for (let round = 0;; round++) {
    const mark = markOf(deferred);
    // Positions of each name that load-time code (outside every deferred body)
    // mentions.
    const named = new Map<string, number[]>();
    for (const s of sites) {
      if ((mark[s.at] ?? 0) !== 0) continue;
      const at = named.get(s.name);
      if (at) at.push(s.at);
      else named.set(s.name, [s.at]);
    }
    // Kept deferred only when the sole mention is its own declaration.
    const next = deferred.filter((f) => {
      if (f.name === "") return true;
      const at = named.get(f.name);
      return at === undefined || (at.length === 1 && at[0] === f.declAt);
    });
    if (next.length === deferred.length) break;
    if (round >= MAX_DEFERRAL_ROUNDS) {
      deferred = [];
      break;
    }
    deferred = next;
  }
  const mark = markOf(deferred);
  const blank = (lines: string[]): string[] => {
    let offset = 0;
    return lines.map((line) => {
      let out = "";
      for (let i = 0; i < line.length; i++) {
        out += (mark[offset + i] ?? 0) > 0 ? " " : line[i];
      }
      offset += line.length + 1;
      return out;
    });
  };
  return { code: blank(views.code), keep: blank(views.keep) };
}

function readsJsEnvironment(code: string): boolean {
  if (JS_ENV.test(code)) return true;
  const destructure = JS_ENV_DESTRUCTURE.exec(code);
  return destructure !== null && JS_ENV_KEY.test(destructure[1] ?? "");
}

function scanJs(content: string): TestStartupHit[] {
  const lines = content.split("\n");
  const { code, keep } = blankDeferred(maskCLike(lines, true));
  const hits: TestStartupHit[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const masked = code[i] ?? "";
    const assignment = JS_ENV_ASSIGN.exec(masked);
    const readable = assignment ? masked.slice(assignment[0].length) : masked;
    if (readsJsEnvironment(readable)) {
      hits.push(hit(i, "js-setup-file", "environment", line));
    }
    const exec = JS_EXEC.exec(masked);
    const network = JS_NET.test(masked) ||
      (exec !== null && PY_FETCH_TOOL.test((keep[i] ?? "").slice(exec.index)));
    if (network) hits.push(hit(i, "js-setup-file", "network", line));
  }
  return hits;
}

/**
 * Report every environment read or network call in the start-up code of a
 * test file. Returns an empty array for paths that are not start-up files.
 */
export function scanTestStartupCode(
  path: string,
  content: string,
): TestStartupHit[] {
  if (isGoTestFile(path)) return scanGo(content);
  if (isPythonTestFile(path)) return scanPython(content);
  if (isJsSetupFile(path)) return scanJs(content);
  return [];
}
