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
 *     at workflow, job or step level) AND, in the same command or pipeline,
 *     applies `base64`, `basenc`, `xxd`, `od`, `hexdump`, `rev`, `fold` or
 *     `cut -c`; or bash-slices an env var bound to a secret (`${VAR:N}`,
 *     `${VAR:N:M}`, `${VAR: -N}`).
 *   - `secrets-serialised` — `toJSON(secrets)` anywhere in a step.
 *   - `env-artifact-upload` — an `actions/upload-artifact` step whose `path`
 *     includes `$GITHUB_ENV`, or a file an EARLIER step of the same job wrote
 *     a secret, the serialised `secrets`/`env` context, or an environment
 *     dump into.
 *
 * Stable id is `BP-SECRET-EXFIL-<workflow-basename>` — one finding per
 * workflow file, severity `high`, mirroring `artifact_upload_scanner.ts`
 * (same live-step selection, in-source `best-practice-ignore` markers and
 * dedup). Every workflow whose YAML cannot be parsed (`parsed === null`)
 * fails closed: it yields a single `unparsed` item, meaning check 27 could
 * not be run on the file, and its finding asks for the YAML to be fixed
 * rather than claiming a secret was exposed.
 *
 * The pure shell-text helpers (`encodedSecretCommand`, `secretWrittenFiles`,
 * `envDataUploadReason`) live in `secret_exposure_text.ts`, which imports no
 * YAML module so the fleet-review scripts can share them. This module keeps
 * the YAML-aware workflow scan.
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
  uploadPathValue,
  workflowBasename,
} from "./artifact_upload_scanner.ts";
import {
  encodedSecretCommand,
  encoderLineRe,
  envDataUploadReason,
  SECRET_ON_COMMAND_ADVICE,
  secretWrittenFiles,
  TOJSON_SECRETS,
} from "./secret_exposure_text.ts";
import { humanWaiverAdvice } from "./suppression_comments.ts";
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

/** A `secrets.` reference somewhere inside one `${{ … }}` expression. */
const SECRETS_IN_EXPR = /\$\{\{[^}$]*\bsecrets[.[]/;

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

/**
 * Scan every workflow file for the three secret-exfiltration forms (plus an
 * `unparsed` item for YAML that does not parse) and return one finding per
 * offending file, sorted by id.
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

    if (file.parsed === null) {
      // Unparseable YAML fails closed: always reported as not checked, never
      // treated as clean.
      items.push({
        job: "unparsed",
        stepIndex: 0,
        line: 1,
        kind: "unparsed",
        detail: "YAML could not be parsed, so secret exfiltration was not " +
          "checked",
      });
    } else if (isRecord(file.parsed) && isRecord(file.parsed.jobs)) {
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

/**
 * Finding for a workflow whose YAML could not be parsed: it says check 27
 * could not be run and asks for the YAML to be fixed. It makes no claim that
 * a secret was exposed and gives no rotation advice.
 */
function buildUnparsedFinding(
  file: WorkflowFile,
  id: string,
  items: readonly SecretExfiltrationItem[],
): SecretExfiltrationFinding {
  return {
    findingId: id,
    workflowPath: file.path,
    items,
    severity: "high",
    title: `🔴 Workflow could not be parsed, so the secret-exfiltration ` +
      `check could not be run (\`${file.path}\`)`,
    file: file.path,
    lines: 1,
    whyItMatters:
      `\`${file.path}\` is not valid YAML, so audit check 27 (secrets ` +
      "dumped to logs, outputs or uploaded artefacts) could not be run on " +
      "it. The file has not been shown to be safe: until it parses, any " +
      "encoded secret output, `toJSON(secrets)` dump or secret-bearing " +
      "artefact upload in it goes unchecked.",
    suggestedFix:
      "Fix the YAML syntax so the workflow parses (for example with " +
      "`actionlint` or a YAML linter); the next audit will then run check 27 " +
      "on it. " +
      humanWaiverAdvice(
        id,
        "the file is intentionally not a workflow",
        "on the first line of the file",
      ),
    evidence: items
      .map((i) => `\`${file.path}\`:${i.line} — ${i.kind}: ${i.detail}`)
      .join("\n"),
  };
}

function buildFinding(
  file: WorkflowFile,
  id: string,
  items: readonly SecretExfiltrationItem[],
): SecretExfiltrationFinding {
  if (items.every((i) => i.kind === "unparsed")) {
    return buildUnparsedFinding(file, id, items);
  }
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
      "secret-bearing artefact path. " +
      "Keep the `env:` row that already gives the step its secret unchanged, " +
      SECRET_ON_COMMAND_ADVICE +
      ", and never print or transform the secret. A renamed or new row is " +
      "blocked by the fleet review as an added secret read, so where the step " +
      "has no such row, use the job's own `GITHUB_TOKEN`, or ask the owner to " +
      "approve the new row. " +
      "Upload only specific build-output paths. " +
      humanWaiverAdvice(
        id,
        "a listed step is intentional and safe",
        "on or directly above the cited line",
      ) +
      " Rotate any secret that may already have been exposed.",
    evidence: items
      .map((i) =>
        `\`${file.path}\`:${i.line} — job \`${i.job}\` step ${i.stepIndex} ` +
        `— ${i.kind}: ${i.detail}`
      )
      .join("\n"),
  };
}
