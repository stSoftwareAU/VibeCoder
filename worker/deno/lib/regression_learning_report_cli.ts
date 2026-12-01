/** Read-only JSON learning report over fix-PR summaries, host ledgers and guidance ledgers (Issue #5695). */
import { readLifecycleLedger } from "./lifecycle_ledger.ts";
import { installConsoleRedaction } from "./console_redaction.ts";
import {
  type EscapedRegressionParse,
  parseEscapedRegressionBlock,
} from "./escaped_regression.ts";
import {
  buildRegressionLearningReport,
  type RegressionLearningEvidence,
} from "./regression_learning_report.ts";
import { redactSecrets } from "./secret_redaction.ts";
import {
  type LedgerRecord,
  parseLedger,
} from "../../../.claude/skills/review-fleet-prs/scripts/guidance.ts";

const USAGE =
  "Usage: deno task regression-learning-report --evidence snapshot.json --summaries <dir> [--summaries <dir> ...] [--guidance guidance.jsonl ...] [host-ledger.jsonl ...]";
const SUMMARY_NAME = /^pr-summary-(\d+)\.md$/;
const OWNER_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const EVIDENCE_KEYS: readonly string[] = [
  "start",
  "end",
  "source",
  "historyComplete",
  "privateRepos",
  "staleIssues",
];

/** Refuse one evidence field by name. */
function refuse(field: string, reason: string): never {
  throw new Error(`Evidence field ${field} ${reason}`);
}

/** Validate the evidence snapshot's shape; every key is required. */
function parseEvidence(value: unknown): RegressionLearningEvidence {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Evidence must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  for (const key of EVIDENCE_KEYS) {
    if (record[key] === undefined) refuse(key, "is required");
  }
  if (typeof record.start !== "string") refuse("start", "must be a string");
  if (typeof record.end !== "string") refuse("end", "must be a string");
  if (typeof record.source !== "string") refuse("source", "must be a string");
  if (typeof record.historyComplete !== "boolean") {
    refuse("historyComplete", "must be boolean");
  }
  if (
    !Array.isArray(record.privateRepos) ||
    !record.privateRepos.every((repo) =>
      typeof repo === "string" && OWNER_NAME.test(repo)
    )
  ) {
    refuse("privateRepos", "must be an array of owner/name strings");
  }
  if (record.staleIssues !== null) {
    if (!Array.isArray(record.staleIssues)) {
      refuse("staleIssues", "must be null or an array");
    }
    for (const [index, row] of record.staleIssues.entries()) {
      const field = `staleIssues[${index}]`;
      if (typeof row !== "object" || row === null || Array.isArray(row)) {
        refuse(field, "must be an object");
      }
      const item = row as Record<string, unknown>;
      if (typeof item.repo !== "string") {
        refuse(`${field}.repo`, "must be a string");
      }
      if (
        typeof item.issueNumber !== "number" ||
        !Number.isSafeInteger(item.issueNumber) || item.issueNumber <= 0
      ) {
        refuse(`${field}.issueNumber`, "must be a positive integer");
      }
      if (typeof item.closedAt !== "string") {
        refuse(`${field}.closedAt`, "must be a string");
      }
      if (!Number.isFinite(Date.parse(item.closedAt))) {
        refuse(`${field}.closedAt`, "must be a date that can be parsed");
      }
    }
  }
  return record as unknown as RegressionLearningEvidence;
}

/** Read one guidance ledger; a malformed line is refused naming the file. */
async function readGuidance(path: string): Promise<LedgerRecord[]> {
  const text = await Deno.readTextFile(path);
  try {
    return parseLedger(text);
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`);
  }
}

/** Read every `pr-summary-<n>.md` directly inside each directory. */
async function readSummaries(
  dirs: readonly string[],
): Promise<
  Array<{ path: string; fixIssue: number; parse: EscapedRegressionParse }>
> {
  const summaries: Array<
    { path: string; fixIssue: number; parse: EscapedRegressionParse }
  > = [];
  for (const dir of dirs) {
    for await (const entry of Deno.readDir(dir)) {
      const match = SUMMARY_NAME.exec(entry.name);
      if (!match) continue;
      const path = `${dir}/${entry.name}`;
      summaries.push({
        path,
        fixIssue: Number(match[1]),
        parse: parseEscapedRegressionBlock(await Deno.readTextFile(path)),
      });
    }
  }
  return summaries;
}

export async function regressionLearningReportCli(
  args: string[],
): Promise<string> {
  if (args[0] === "--help") return USAGE;
  const evidencePaths: string[] = [];
  const summaryDirs: string[] = [];
  const guidancePaths: string[] = [];
  const ledgerPaths: string[] = [];
  const repeatable = new Map<string, string[]>([
    ["--evidence", evidencePaths],
    ["--summaries", summaryDirs],
    ["--guidance", guidancePaths],
  ]);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const target = repeatable.get(arg);
    if (target) {
      const value = args[index + 1];
      if (!value) {
        throw new Error(`${arg} needs a value; use --help for usage`);
      }
      index++;
      target.push(value);
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option ${arg}; use --help for usage`);
    } else {
      ledgerPaths.push(arg);
    }
  }
  if (evidencePaths.length !== 1 || summaryDirs.length === 0) {
    throw new Error(
      "Supply --evidence once and at least one --summaries directory; use --help for usage",
    );
  }
  const evidence = parseEvidence(
    JSON.parse(await Deno.readTextFile(evidencePaths[0]!)),
  );
  const summaries = await readSummaries(summaryDirs);
  const events = (await Promise.all(
    ledgerPaths.map((path) => readLifecycleLedger(path)),
  )).flat();
  const guidance = guidancePaths.length === 0
    ? null
    : (await Promise.all(guidancePaths.map(readGuidance))).flat();
  return JSON.stringify(
    await buildRegressionLearningReport({
      evidence,
      summaries,
      events,
      guidance,
    }),
    null,
    2,
  );
}

if (import.meta.main) {
  installConsoleRedaction();
  try {
    console.log(await regressionLearningReportCli(Deno.args));
  } catch (error) {
    console.error(redactSecrets(String(error)));
    Deno.exitCode = 1;
  }
}
