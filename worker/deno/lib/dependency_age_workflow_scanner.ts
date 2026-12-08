/** Explicit zero-age overrides in native Deno workflow commands (Issue #5751). */
import {
  collectRunSteps,
  lineOfCommand,
  packageSlug,
  parsedShellCommands,
} from "./ci_install_pin_scanner.ts";
import { parseMinimumDependencyAgeHours } from "./deno_minimum_dependency_age.ts";
import {
  isFindingSuppressed,
  type WorkflowFile,
} from "./workflow_scan_common.ts";

export interface DependencyAgeWorkflowFinding {
  findingId: string;
  file: string;
  workflowPath: string;
  lines: number;
  title: string;
  severity: "medium";
  whyItMatters: string;
  suggestedFix: string;
  evidence: string;
  steps: { job: string; stepIndex: number; line: number }[];
}

export const dependencyAgeStepId = (path: string, job: string, step: number) =>
  `BP-DEPENDENCY-AGE-${packageSlug(path)}-${packageSlug(job)}-${step}`;

const FLAGS = ["--minimum-dependency-age", "--min-dep-age"];
const COMMANDS = new Set(["update", "outdated", "install", "add"]);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** One deduplicated finding per file; the gate receives each offending step. */
export function scanDependencyAgeBypasses(
  files: readonly WorkflowFile[],
  options: {
    knownOpenFindingIds?: Iterable<string>;
    honourSuppressions?: boolean;
  } = {},
): DependencyAgeWorkflowFinding[] {
  const known = new Set(options.knownOpenFindingIds ?? []);
  const findings: DependencyAgeWorkflowFinding[] = [];
  for (const file of files) {
    const id = `BP-DEPENDENCY-AGE-${packageSlug(file.path)}`;
    if (known.has(id)) continue;
    const malformed = !record(file.parsed);
    const steps: DependencyAgeWorkflowFinding["steps"] = [];
    const evidence: string[] = [];
    const claimed = new Set<number>();
    for (const step of collectRunSteps(file.parsed, file.kind)) {
      for (const command of parsedShellCommands(step.run)) {
        const tokens = command.tokens;
        if (tokens[0] !== "deno" || !COMMANDS.has(tokens[1] ?? "")) continue;
        const bypass = tokens.some((token, i) =>
          FLAGS.some((flag) => {
            const value = token === flag
              ? tokens[i + 1]
              : token.startsWith(`${flag}=`)
              ? token.slice(flag.length + 1)
              : undefined;
            return value !== undefined &&
              parseMinimumDependencyAgeHours(value) === 0;
          })
        );
        if (!bypass) continue;
        const line = lineOfCommand(
          file.rawText.split("\n"),
          command.anchor,
          claimed,
        );
        if (
          options.honourSuppressions !== false &&
          isFindingSuppressed(file, line, id)
        ) continue;
        steps.push({ job: step.job, stepIndex: step.stepIndex, line });
        evidence.push(`- ${file.path}:${line} — ${command.command}`);
      }
    }
    if (malformed) {
      steps.push({ job: "unparsed", stepIndex: 0, line: 1 });
      evidence.push(`- ${file.path}: YAML could not be checked`);
    }
    if (steps.length === 0) continue;
    findings.push({
      findingId: id,
      file: file.path,
      workflowPath: file.path,
      lines: steps[0]!.line,
      title: malformed
        ? "🟠 Restore readable dependency-update workflow YAML"
        : "🟠 Preserve minimum release age during dependency selection",
      severity: "medium",
      whyItMatters: malformed
        ? "Workflow YAML could not be checked; an unread file is not a clean dependency-age scan."
        : "A native Deno command explicitly disables release-age selection. An immature patch alone does not authorise an emergency exception.",
      suggestedFix:
        "Use the configured minimum age and an eligible predecessor, or retain the saved graph when an optional refresh cannot qualify. Emergency external exceptions require explicit maintainer authorisation for the exact package/version. Each repository owns its reviewed workflow fix.",
      evidence: evidence.join("\n"),
      steps,
    });
  }
  return findings;
}
