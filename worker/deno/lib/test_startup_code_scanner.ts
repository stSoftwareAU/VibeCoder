/**
 * Deterministic definition of "test start-up code" for the supply-chain
 * detection check `SCD-TEST-STARTUP` (Issue #5863).
 *
 * Start-up code is code that runs automatically when a test binary or
 * package loads, before any individual test is selected: a Go `init()` in a
 * `_test.go` file, Python `conftest.py` / test-module import-time
 * statements, and JS/TS test setup files. A payload hidden there executes
 * inside every existing test job, so an environment read or a network call
 * in such code is the signal this scanner reports.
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
const GO_ENV =
  /\b(?:os|syscall)\.(?:Getenv|LookupEnv|Environ)\b|\/proc\/self\/environ/;
const GO_NET =
  /\bhttp\.(?:Get|Post|PostForm|Head|NewRequest|DefaultClient)\b|&http\.Client\b|\bhttp\.Client\{|\bnet\.Dial(?:Timeout)?\(|\btls\.Dial\(/;
const GO_EXEC = /\bexec\.Command(?:Context)?\(/;
const GO_EXEC_TARGET =
  /["`](?:\/(?:usr\/)?(?:local\/)?bin\/)?(?:curl|wget|nc|sh|bash)["`]/;

const PY_ENV = /\bos\.(?:environ|getenv|environb)\b/;
const PY_NET =
  /\burllib\.request\b|\burlopen\(|\brequests\.(?:get|post|put|patch|request)\(|\bhttp\.client\b|(?<![\w.])socket\.|\bhttpx\./;
const PY_SUBPROCESS = /\bsubprocess\.\w+\(/;
const PY_FETCH_TOOL = /\b(?:curl|wget)\b/;
const PY_BLOCK_HEADER = /^(?:async\s+def|def|class)\b/;
const PY_IMPORT = /^(?:import|from)\s/;
const PY_STRING_LITERAL = /"[^"\n]*"|'[^'\n]*'/g;

const JS_ENV = /\bprocess\.env\b|\bDeno\.env\.(?:get|toObject)\b|\bBun\.env\b/;
const JS_ENV_ASSIGN =
  /^\s*process\.env(?:\.\w+|\["[^"\n]*"\]|\['[^'\n]*'\])\s*=(?!=)/;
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

function scanGo(content: string): TestStartupHit[] {
  const lines = content.split("\n");
  const inBody = goInitBodyLines(lines);
  const hits: TestStartupHit[] = [];
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith("//") || !inBody[i]) continue;
    const line = lines[i] ?? "";
    if (GO_ENV.test(line)) hits.push(hit(i, "go-init", "environment", line));
    let network = GO_NET.test(line);
    if (!network && GO_EXEC.test(line)) {
      const window = lines.slice(i, i + 3).join(" ");
      network = GO_EXEC_TARGET.test(window);
    }
    if (network) hits.push(hit(i, "go-init", "network", line));
  }
  return hits;
}

function scanPython(content: string): TestStartupHit[] {
  const lines = content.split("\n");
  const hits: TestStartupHit[] = [];
  const defIndents: number[] = []; // indents of enclosing def/class headers
  let parenDepth = 0;
  let tripleDelimiter = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (tripleDelimiter) {
      if (trimmed.includes(tripleDelimiter)) tripleDelimiter = "";
      continue;
    }
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const continuation = parenDepth > 0;
    if (!continuation) {
      const indent = line.length - line.trimStart().length;
      while (
        defIndents.length > 0 &&
        (defIndents[defIndents.length - 1] ?? 0) >= indent
      ) defIndents.pop();
      if (PY_BLOCK_HEADER.test(trimmed)) {
        defIndents.push(indent);
      }
    }
    const stripped = trimmed.replace(PY_STRING_LITERAL, '""');
    for (const ch of stripped) {
      if (ch === "(" || ch === "[" || ch === "{") parenDepth++;
      else if (ch === ")" || ch === "]" || ch === "}") {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (ch === "#") break;
    }
    for (const delimiter of ['"""', "'''"]) {
      const parts = trimmed.split(delimiter).length - 1;
      if (parts % 2 === 1) tripleDelimiter = delimiter;
    }
    const insideDef = defIndents.length > 0;
    if (insideDef || PY_IMPORT.test(trimmed)) continue;
    if (PY_ENV.test(line)) {
      hits.push(hit(i, "python-import-time", "environment", line));
    }
    const network = PY_NET.test(line) ||
      (PY_SUBPROCESS.test(line) && PY_FETCH_TOOL.test(line));
    if (network) hits.push(hit(i, "python-import-time", "network", line));
  }
  return hits;
}

function scanJs(content: string): TestStartupHit[] {
  const lines = content.split("\n");
  const hits: TestStartupHit[] = [];
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith("//")) continue;
    const assignment = JS_ENV_ASSIGN.exec(line);
    const readable = assignment ? line.slice(assignment[0].length) : line;
    if (JS_ENV.test(readable)) {
      hits.push(hit(i, "js-setup-file", "environment", line));
    }
    const network = JS_NET.test(line) ||
      (JS_EXEC.test(line) && PY_FETCH_TOOL.test(line));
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
