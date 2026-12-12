/**
 * Deterministic secret-exposure scan for fleet and Dependabot PR review
 * (Issue #5863).
 *
 * Reads a unified diff and reports, over ADDED lines only, the blocking
 * findings named by `CODING-STANDARDS.md` "Never expose a secret, widen its
 * scope or add test start-up code":
 *
 * - under `.github/workflows/` or `.github/actions/` (any depth):
 *   a secret read (`secrets.NAME` inside `${{ }}`, other than
 *   `GITHUB_TOKEN`, `toJSON(secrets)` or `secrets: inherit`); an outbound
 *   network command (`curl`, `wget`, `Invoke-WebRequest`, `iwr`,
 *   `Invoke-RestMethod`, `irm`, `nc`, `ncat`, `netcat`) whose URL hosts are
 *   not all package hosts, or whose host cannot be read (fail closed); an
 *   `actions/upload-artifact` step whose `path:` carries environment data;
 * - a NEW test start-up file (`isTestStartupFile`) whose start-up code reads
 *   the environment or makes network calls. An edited test file is not
 *   judged by this rule: the rule is about new test files.
 *
 * The fleet reviewer (`gate.ts` computes it, `post.ts` applies it through
 * `applyDummyTestScan`) treats every finding as blocking whatever the model
 * said. Package hosts are the `registry` and `github` hosts of
 * `BUILTIN_EGRESS_RULES` (exact match). Every regular expression is linear:
 * no overlapping quantifiers; values are read with `[^\n]*`.
 *
 * Australian English throughout.
 *
 * @module
 */

import { parseHunks } from "./dummy_test_scan.ts";
import type { Hunk } from "./dummy_test_scan.ts";
import { BUILTIN_EGRESS_RULES } from "./egress_allowlist.ts";
import { inlineSafe } from "./review_checklists.ts";
import {
  envDataUploadReason,
  secretWrittenFiles,
} from "./secret_exfiltration_scanner.ts";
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
  /** Files the scan could not read (git quoted the header path). */
  notChecked: string[];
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
const EXPRESSION = /\$\{\{([^}\n]*)\}\}/g;
const SECRET_DOT = /\bsecrets\.([A-Za-z_][A-Za-z0-9_-]*)/gi;
const SECRET_BRACKET = /\bsecrets\s*\[\s*['"]([^'"\n]*)['"]/gi;
const TOJSON_SECRETS = /toJSON\(\s*secrets\s*\)/i;
const SECRETS_INHERIT = /^\s*secrets:\s*inherit\b/;
const URL_AUTHORITY = /https?:\/\/([^\s/"'`\\)<>?#]*)/gi;
const YAML_PREFIX = /^\s*(?:-\s+)?/;
const YAML_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/;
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
const UPLOAD_ARTIFACT = /\buses:\s*['"]?actions\/upload-artifact\b/;
const PATH_KEY = /^(\s*)path:[ \t]*([^\n]*)$/;

interface Row {
  text: string;
  line: number;
}

const indentOf = (text: string) => text.length - text.trimStart().length;

/** The added rows of a hunk, contiguous runs only (for `\` continuations). */
function addedRows(hunk: Hunk): Row[] {
  return hunk.lines.filter((l) => l.added).map((l) => ({
    text: l.text,
    line: l.line,
  }));
}

function snippet(text: string): string {
  return inlineSafe(text, 160);
}

/** Secret reads on one line: the offending expression text, or null. */
function secretReadOn(text: string): string | null {
  if (text.trimStart().startsWith("#")) return null;
  if (SECRETS_INHERIT.test(text)) {
    return "`secrets: inherit` passes every secret";
  }
  for (const m of text.matchAll(EXPRESSION)) {
    const expr = m[1] as string;
    if (TOJSON_SECRETS.test(expr)) {
      return "`toJSON(secrets)` serialises every secret";
    }
    for (const re of [SECRET_DOT, SECRET_BRACKET]) {
      for (const s of expr.matchAll(re)) {
        if ((s[1] as string).toUpperCase() !== "GITHUB_TOKEN") {
          return `reads the stored secret \`${
            inlineSafe(s[1] as string, 60)
          }\``;
        }
      }
    }
  }
  return null;
}

/** Hosts a logical line names; null entries are hosts that cannot be read. */
function hostsIn(text: string): (string | null)[] {
  const out: (string | null)[] = [];
  for (const m of text.matchAll(URL_AUTHORITY)) {
    let authority = m[1] as string;
    authority = authority.slice(authority.lastIndexOf("@") + 1);
    const colon = authority.indexOf(":");
    const host = (colon < 0 ? authority : authority.slice(0, colon))
      .toLowerCase();
    out.push(/^[a-z0-9][a-z0-9.-]*$/.test(host) ? host : null);
  }
  return out;
}

/** Whether a line runs a network command (not a `uses:`/`with:` value). */
function networkCommandOn(text: string): boolean {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("#")) return false;
  let body = text.slice((YAML_PREFIX.exec(text) as RegExpExecArray)[0].length);
  const key = YAML_KEY.exec(body);
  if (key) {
    if (key[1] !== "run") return false;
    body = body.slice(key[0].length);
  }
  for (const segment of body.split(/[;&|(`]|\$\(/)) {
    const words = segment.split(/\s+/).filter((w) => w !== "");
    for (const raw of words) {
      const word = raw.replace(/^["']+|["']+$/g, "");
      const lower = word.slice(word.lastIndexOf("/") + 1).toLowerCase();
      if (COMMAND_PREFIXES.has(lower)) continue;
      if (NETWORK_COMMANDS.has(lower)) return true;
      break;
    }
  }
  return false;
}

/** Logical rows: added rows joined across a trailing `\` continuation. */
function logicalRows(rows: Row[]): Row[] {
  const out: Row[] = [];
  for (let i = 0; i < rows.length; i++) {
    let text = rows[i]!.text;
    const start = rows[i]!;
    let last = start.line;
    while (
      text.trimEnd().endsWith("\\") && i + 1 < rows.length &&
      rows[i + 1]!.line === last + 1
    ) {
      i++;
      last = rows[i]!.line;
      text = `${text.trimEnd().slice(0, -1)} ${rows[i]!.text}`;
    }
    out.push({ text, line: start.line });
  }
  return out;
}

function uploadFindings(
  rows: Row[],
  written: ReadonlySet<string>,
  add: (line: number, problem: string, fix: string) => void,
) {
  for (let i = 0; i < rows.length; i++) {
    const uses = rows[i]!;
    if (!UPLOAD_ARTIFACT.test(uses.text)) continue;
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
      let pathText = (m[2] as string).replace(/^[|>][-+]?$/, "");
      for (let k = j + 1; k < rows.length; k++) {
        const next = rows[k]!;
        if (next.text.trim() === "" || indentOf(next.text) <= pathIndent) break;
        pathText += `\n${next.text.trim().replace(/^-\s+/, "")}`;
      }
      const reason = envDataUploadReason(pathText, written);
      if (reason !== null) {
        add(
          row.line,
          `Artifact upload of environment data: ${reason} (\`${
            snippet(row.text)
          }\`).`,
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
  add: (line: number, problem: string, fix: string) => void,
) {
  const all = hunks.flatMap(addedRows);
  const written = new Set(
    secretWrittenFiles(all.map((r) => r.text).join("\n"), new Set()),
  );
  for (const hunk of hunks) {
    const rows = addedRows(hunk);
    for (const row of rows) {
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
    for (const row of logicalRows(rows)) {
      if (!networkCommandOn(row.text)) continue;
      const hosts = hostsIn(row.text);
      const bad = hosts.length === 0
        ? "no literal host could be read"
        : hosts.some((h) => h === null)
        ? "a host could not be read"
        : hosts.find((h) => !PACKAGE_HOSTS.has(h as string)) !== undefined
        ? `the host \`${
          inlineSafe(
            hosts.find((h) => !PACKAGE_HOSTS.has(h as string)) as string,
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
    uploadFindings(rows, written, add);
  }
}

/** Scan a unified diff for secret exposure in workflows and new test start-up code. */
export function scanSecretExposure(diff: string): SecretExposureScan {
  const hunks = parseHunks(diff);
  const collected: SecretExposureFinding[] = [];
  const seen = new Set<string>();
  const notChecked: string[] = [];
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
      notChecked.push(file);
      if (/\.github\/|test|spec|conftest|setup/i.test(file)) {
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
    if (WORKFLOW_PATH.test(file)) scanWorkflowHunk(file, fileHunks, add);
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
  return { findings, notChecked: [...new Set(notChecked)] };
}
