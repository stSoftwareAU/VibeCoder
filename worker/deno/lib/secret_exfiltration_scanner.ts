/**
 * Native secret-exfiltration pre-filer for the github-actions-audit template
 * (Issue #5863, lessons from the HashiCorp CI compromise).
 *
 * Deterministically flags the statically-decidable core of prompt check 27
 * ("Secrets dumped to logs, outputs, or uploaded artefacts"). GitHub's log
 * masking only matches the literal secret value, so any transformation of a
 * secret (base64, hex, reversal, slicing, one character per line) defeats it
 * and leaves the secret readable by anyone who can read the log. Three forms
 * are flagged, each as one item inside a single finding per workflow file:
 *
 *   - `encoded-secret-output` — a shell command that references a secret
 *     (`${{ secrets.X }}`, `toJSON(secrets)`, or an env var bound to a secret
 *     at workflow, job or step level) AND applies `base64`, `basenc`, `xxd`,
 *     `od`, `hexdump`, `rev`, `fold`, `cut -c`, or bash slicing `${VAR:N:M}`.
 *   - `secrets-serialised` — `toJSON(secrets)` anywhere in a step.
 *   - `env-artifact-upload` — an `actions/upload-artifact` step whose `path`
 *     includes `$GITHUB_ENV`, or a file an EARLIER step of the same job wrote
 *     a secret, the serialised `secrets`/`env` context, or an environment
 *     dump into.
 *
 * Stable id is `BP-SECRET-EXFIL-<workflow-basename>` — one finding per
 * workflow file, severity `high`, mirroring `artifact_upload_scanner.ts`
 * (same live-step selection, in-source `best-practice-ignore` markers and
 * dedup). A workflow whose YAML cannot be parsed but which mentions secrets
 * is reported as not checked (an `unparsed` item) rather than treated as
 * clean.
 *
 * Pure aside from reading the already-parsed/raw `WorkflowFile`. Never throws
 * on malformed input. Every regex here is free of overlapping quantifiers and
 * reads at most one line at a time, so hostile workflow text cannot cause
 * catastrophic backtracking.
 *
 * Australian English throughout (behaviour, organisation, artefact).
 */

import {
  isRecord,
  isUploadArtifactStep,
  slugify,
  unquote,
  uploadPathValue,
  workflowBasename,
} from "./artifact_upload_scanner.ts";
import {
  selectLiveSteps,
  type WorkflowFile,
  type WorkflowFindingSeverity,
} from "./workflow_scan_common.ts";

/** What kind of exfiltration an item records. */
export type SecretExfiltrationKind =
  | "encoded-secret-output"
  | "secrets-serialised"
  | "env-artifact-upload"
  | "unparsed";

/** One offending step inside a workflow file. */
export interface SecretExfiltrationItem {
  job: string;
  /** 0-based index of the step within the job's `steps` array. */
  stepIndex: number;
  /** Best-effort 1-based line. */
  line: number;
  kind: SecretExfiltrationKind;
  detail: string;
}

/** One finding per workflow file. */
export interface SecretExfiltrationFinding {
  findingId: string;
  workflowPath: string;
  items: readonly SecretExfiltrationItem[];
  severity: WorkflowFindingSeverity;
  title: string;
  file: string;
  lines: number;
  whyItMatters: string;
  suggestedFix: string;
  evidence: string;
}

/** Options for {@link scanSecretExfiltration}. */
export interface ScanSecretExfiltrationOptions {
  suppressedIds?: Iterable<string>;
  knownOpenFindingIds?: Iterable<string>;
}

// ---------------------------------------------------------------------------
// Regexes (single-line, no overlapping quantifiers)
// ---------------------------------------------------------------------------

/** `${{ secrets.X }}` / `${{ secrets['X'] }}` reference. */
const SECRETS_EXPR = /\$\{\{\s*secrets[.[]/;
/** A `secrets.` reference somewhere inside one `${{ … }}` expression. */
const SECRETS_IN_EXPR = /\$\{\{[^}$]*\bsecrets[.[]/;
const TOJSON_SECRETS = /\btojson\(\s*secrets\s*\)/i;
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function secretValue(value: unknown): boolean {
  return typeof value === "string" && SECRETS_IN_EXPR.test(value);
}

function addSecretEnv(out: Set<string>, env: unknown): void {
  if (!isRecord(env)) return;
  for (const [name, value] of Object.entries(env)) {
    if (secretValue(value)) out.add(name);
  }
}

/**
 * Env var names bound to a secret (`NAME: ${{ secrets.X }}`) at workflow,
 * job or step `env:` level.
 */
export function secretEnvVars(
  parsedWorkflow: unknown,
  jobValue: unknown,
  step: Record<string, unknown> | undefined,
): Set<string> {
  const out = new Set<string>();
  if (isRecord(parsedWorkflow)) addSecretEnv(out, parsedWorkflow["env"]);
  if (isRecord(jobValue)) addSecretEnv(out, jobValue["env"]);
  if (step !== undefined) addSecretEnv(out, step["env"]);
  return out;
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
 * references a secret and applies an encoding/obfuscation; otherwise null.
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
 * multi-line list) includes `GITHUB_ENV` or a file a prior step wrote
 * secrets into; otherwise null.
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

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

function findingIdFor(workflowPath: string): string {
  return `BP-SECRET-EXFIL-${slugify(workflowBasename(workflowPath))}`;
}

function itemStepId(
  workflowPath: string,
  job: string,
  stepIndex: number,
): string {
  return `${findingIdFor(workflowPath)}-${slugify(job)}-${stepIndex}`;
}

/** First unclaimed 1-based line matching `re`, claiming it; 1 when none. */
function claimLine(
  lines: readonly string[],
  re: RegExp,
  claimed: Set<number>,
): number {
  for (let i = 0; i < lines.length; i++) {
    if (claimed.has(i)) continue;
    if (re.test(lines[i] as string)) {
      claimed.add(i);
      return i + 1;
    }
  }
  return 1;
}

function encoderLineRe(name: string): RegExp {
  if (name === "slice") return /\$\{[A-Za-z_][A-Za-z0-9_]*:/;
  if (name === "cut -c") return CUT_CHARS;
  return new RegExp(
    `(?:^|[\\s|;&(\`])${name}(?=$|[\\s|;&)\`])`,
  );
}

/**
 * Scan every workflow file for the three secret-exfiltration forms and
 * return one finding per offending file, sorted by id.
 */
export function scanSecretExfiltration(
  files: readonly WorkflowFile[],
  opts: ScanSecretExfiltrationOptions = {},
): SecretExfiltrationFinding[] {
  const suppressed = new Set(opts.suppressedIds ?? []);
  const knownOpen = new Set(opts.knownOpenFindingIds ?? []);
  const findings: SecretExfiltrationFinding[] = [];

  for (const file of files) {
    if (file.kind !== "workflow") continue;
    const findingId = findingIdFor(file.path);
    const items: SecretExfiltrationItem[] = [];
    const rawLines = file.rawText.split("\n");
    const claimed = new Set<number>();

    if (!isRecord(file.parsed)) {
      // Unparseable YAML is reported as not checked, never as clean.
      if (
        file.parsed === null &&
        (SECRETS_EXPR.test(file.rawText) || /\bsecrets\./.test(file.rawText))
      ) {
        items.push({
          job: "unparsed",
          stepIndex: 0,
          line: 1,
          kind: "unparsed",
          detail: "YAML could not be parsed, so secret exfiltration was not " +
            "checked",
        });
      }
    } else if (isRecord(file.parsed.jobs)) {
      for (const [jobName, jobValue] of Object.entries(file.parsed.jobs)) {
        if (!isRecord(jobValue) || !Array.isArray(jobValue.steps)) continue;
        const written = new Set<string>();
        const steps: unknown[] = jobValue.steps;
        for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
          const step = steps[stepIndex];
          if (!isRecord(step)) continue;
          const add = (
            kind: SecretExfiltrationKind,
            line: number,
            detail: string,
          ) => items.push({ job: jobName, stepIndex, line, kind, detail });

          if (TOJSON_SECRETS.test(JSON.stringify(step))) {
            add(
              "secrets-serialised",
              claimLine(rawLines, TOJSON_SECRETS, claimed),
              "`toJSON(secrets)` serialises every secret in the repository",
            );
          }

          const run = step["run"];
          if (typeof run === "string") {
            const vars = secretEnvVars(file.parsed, jobValue, step);
            const enc = encodedSecretCommand(run, vars);
            if (enc !== null) {
              add(
                "encoded-secret-output",
                claimLine(rawLines, encoderLineRe(enc), claimed),
                `a secret is passed through \`${enc}\`, which defeats ` +
                  "GitHub's log masking",
              );
            }
            for (const f of secretWrittenFiles(run, vars)) written.add(f);
          }

          if (isUploadArtifactStep(step)) {
            const line = claimLine(rawLines, /upload-artifact/i, claimed);
            const pathValue = uploadPathValue(step);
            if (typeof pathValue === "string") {
              const reason = envDataUploadReason(pathValue, written);
              if (reason !== null) add("env-artifact-upload", line, reason);
            }
          }
        }
      }
    }

    if (items.length === 0) continue;
    items.sort((a, b) => a.line - b.line);
    const live = selectLiveSteps(items, {
      file,
      findingId,
      stepId: (i) => itemStepId(file.path, i.job, i.stepIndex),
      suppressedIds: suppressed,
      knownOpenIds: knownOpen,
    });
    if (live.length === 0) continue;
    findings.push(buildFinding(file, findingId, live));
  }

  findings.sort((a, b) => a.findingId.localeCompare(b.findingId));
  return findings;
}

function buildFinding(
  file: WorkflowFile,
  id: string,
  items: readonly SecretExfiltrationItem[],
): SecretExfiltrationFinding {
  const count = items.length;
  const list = items
    .map((i) =>
      `job \`${i.job}\` step ${i.stepIndex} (line ${i.line}): ${i.detail}`
    )
    .join("; ");
  return {
    findingId: id,
    workflowPath: file.path,
    items,
    severity: "high",
    title:
      `🔴 ${
        count === 1 ? "A step exposes" : `${count} steps expose`
      } secrets through encoded output, serialisation or artefacts ` +
      `(\`${file.path}\`)`,
    file: file.path,
    lines: items[0]?.line ?? 1,
    whyItMatters:
      `\`${file.path}\` has ${count} step(s) that can leak secret values: ` +
      `${list}. GitHub only masks a secret's literal value, so base64, hex, ` +
      "reversed, sliced or one-character-per-line output reaches the log " +
      "intact, `toJSON(secrets)` serialises every secret, and an artefact " +
      "holding `$GITHUB_ENV` or an environment dump is downloadable by " +
      "every collaborator. Treat any affected secret as exposed and rotate it.",
    suggestedFix:
      "Remove the encoded echo, the `toJSON(secrets)` dump and the " +
      "secret-bearing artefact path. Pass each secret only via a step-level " +
      "`env:` to the tool that needs it, and never print or transform it. " +
      "Upload only specific build-output paths. If a listed step is " +
      `intentional and safe, suppress it with an in-source \`# ` +
      `best-practice-ignore: ${id} — <reason>\` comment above the step. ` +
      "Rotate any secret that may already have been exposed.",
    evidence: items
      .map((i) =>
        `\`${file.path}\`:${i.line} — job \`${i.job}\` step ${i.stepIndex} ` +
        `— ${i.kind}: ${i.detail}`
      )
      .join("\n"),
  };
}
