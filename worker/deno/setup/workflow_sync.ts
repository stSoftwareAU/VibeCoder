/**
 * Workflow synchronisation across all monitored repositories.
 *
 * Orchestrates language detection, workflow auditing, issue creation and
 * closure of trusted generated requests missing root-project markers. Issues are created in the TARGET
 * repository (not VibeCoder) and are idempotent — running twice will not
 * create duplicates.
 *
 * Issue #1395: Add workflow-sync subcommand to setup CLI.
 *
 * Specs that share one workflow file can share one gap, so a capability an
 * open partial request or PR already covers for that file is not requested
 * again (Issue #6567).
 *
 * The dedup search runs `--state all`; a closed request retired by a trusted
 * missing-root-project comment no longer suppresses a later request. A tag is a string in an
 * issue body, which on a public repository anyone who can open an issue
 * writes, so the match is author-verified against the fleet identity
 * (`lib/alert_dedup_authors.ts`) before it may suppress anything. The fail
 * direction is towards filing: an unresolvable fleet raises the issue, and
 * a duplicate a maintainer closes beats a missing-workflow issue that is
 * never raised again.
 */

import {
  detectRepoLanguages,
  type LanguageDetectorOptions,
  type RepoLanguages,
} from "../lib/language_detector.ts";
import {
  auditRepoWorkflows,
  type PartialMatch,
  type WorkflowAuditOptions,
  type WorkflowAuditResult,
} from "../lib/workflow_auditor.ts";
import { neutraliseCommentDelimiters } from "../lib/agent_marker_neutralisation.ts";
import { openFleetPrPaths } from "../lib/open_pr_workflow_paths.ts";
import {
  capabilityLabelForGroup,
  DEPENDABOT_CONFIG_YAML_PATH,
  specRepoPath,
  type WorkflowSpec,
} from "../lib/workflow_definitions.ts";
import {
  appTokenPrerequisites,
  type AppTokenWorkflow,
  readDefaultBranch,
  selectedAppPath,
  specForRepo,
} from "../lib/app_token_workflows.ts";
import {
  checkNamesFromWorkflow,
  requiredStatusCheckSection,
} from "../lib/required_status_check_guidance.ts";
import {
  ALERT_DEDUP_JSON_FIELDS,
  type AlertDedupAuthorOptions,
  type AlertDedupRow,
  selectFleetAuthoredMatches,
} from "../lib/alert_dedup_authors.ts";
import {
  type FenceLine,
  isClosingFence,
  parseFenceLine,
} from "../lib/markdown_code_spans.ts";
import {
  type ActionPinResolverDeps,
  applyResolvedPins,
  resolveActionPins,
  type ResolvedActionPins,
} from "../lib/action_pin_resolver.ts";
import { WORKFLOW_FILE_CHECKS } from "../lib/workflow_file_checks.ts";
import {
  UBUNTU_SECURITY_CAPABILITY,
  UBUNTU_SECURITY_ROLLOUT_MARKER,
  ubuntuSecurityAssetSection,
} from "../lib/ubuntu_security_workflow.ts";
import {
  hasApplicabilityClosure,
  reconcileInapplicableWorkflowIssues,
} from "../lib/purge_stale_workflow_issues.ts";
import { createSetupRunCommand } from "./setup_command_runner.ts";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Output from a shell command. */
export interface CommandOutput {
  success: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Options for workflow sync operations.
 *
 * Extends {@link AlertDedupAuthorOptions}: `fleetAuthors` (tests) or the
 * configured fleet identity (production) decides whose dedup tag counts.
 */
export interface WorkflowSyncOptions extends AlertDedupAuthorOptions {
  /** Override for command execution (testing). */
  runCommand?: (cmd: string[]) => Promise<CommandOutput>;
  /** Custom gh config directory (from .config.json gh_config_dir). */
  ghConfigDir?: string;
  /** Whether to perform a dry run (report only, no issue creation). */
  dryRun?: boolean;
  /** Sink for the author-verification diagnostics. Defaults to `console.warn`. */
  log?: (message: string) => void;
  /**
   * Path to the local working tree of the repository being synced.
   * When provided, the auditor reads workflow files from disk instead
   * of issuing `gh api` calls (Issue #1811). Used by single-repo
   * `syncWorkflowsForRepo` calls.
   */
  localRepoPath?: string;
  /**
   * Directory containing per-repo clones (typically `WORK_DIR`). Used
   * by `syncWorkflowsForAllRepos` to derive a per-repo
   * `localRepoPath` (`<workDir>/<repoName>`) so each audit reads from
   * the local clone where one exists. Ignored when `localRepoPath` is
   * already set.
   */
  workDir?: string;
  /**
   * Resolve the action pins every rendered issue body carries (Issue
   * #1824). Defaults to {@link resolveActionPins} over the same runner the
   * `gh` calls use, so no new credential path is introduced.
   *
   * Called at most once per sync, lazily — immediately before the first body
   * it renders — so a run that files nothing (a dry run, or a repo whose
   * issues all exist already) never resolves at all.
   */
  resolvePins?: PinResolver;
  /** Workflows selected for a GitHub App token (Issue #5861). */
  appTokenWorkflows?: readonly AppTokenWorkflow[];
}

/** Resolve the whole pin catalogue against upstream. */
export type PinResolver = () => Promise<ResolvedActionPins>;

/** The pins a rendered issue body is interpolated with. */
export type ResolvedPins = ResolvedActionPins["pins"];

/** Result of syncing workflows for a single repo. */
export interface WorkflowSyncResult {
  ok: boolean;
  repo: string;
  /** Languages detected in the repo. */
  languages: string[];
  /** Number of workflows already present. */
  present: number;
  /** Number of issues raised for missing workflows. */
  issuesRaised: number;
  /** Number of issues skipped (already exist). */
  issuesSkipped: number;
  /** Number of workflows with partial matches. */
  partial: number;
  /** Number of issues raised for partially matching workflows. */
  partialIssuesRaised: number;
  /** Number of partial-match issues skipped (already exist). */
  partialIssuesSkipped: number;
  /** Error message if the sync failed. */
  error?: string;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Generate the deduplication tag for a missing workflow spec. */
export function deduplicationTag(specId: string): string {
  return `<!-- vibe-coder:workflow-sync:${specId} -->`;
}

/** Generate the deduplication tag for a partially matching workflow spec. */
export function partialDeduplicationTag(specId: string): string {
  return `<!-- vibe-coder:workflow-sync:partial:${specId} -->`;
}

/**
 * Check if an issue already exists in the target repo carrying the given tag.
 *
 * Searches all states for fleet-authored matches. A trusted applicability
 * closure (missing root project, or a public-only spec on a private repo)
 * retires a closed match; a failed comment lookup skips the spec.
 */
async function issueExistsByTag(
  repo: string,
  tag: string,
  runner: (cmd: string[]) => Promise<CommandOutput>,
  options: AlertDedupAuthorOptions,
  log: (message: string) => void,
  requiredLeadingMarker?: string,
): Promise<boolean> {
  // Search both states: a closed issue suppresses recreation unless a trusted
  // applicability closure retired it (Issue #4887). Issue #1829: a
  // dedup limited to `--state open` allowed setup to re-raise issues
  // for workflows that were already present and had a prior sync issue
  // closed against them.
  //
  // `--limit 1` would let a single planted issue occupy the only slot the
  // search returns, so the limit is wide enough to see past one and the
  // tag is re-checked against each body rather than trusted from the
  // search alone.
  const result = await runner([
    "gh",
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "all",
    "--search",
    `"${tag}" in:body`,
    "--json",
    `${ALERT_DEDUP_JSON_FIELDS},state`,
    "--limit",
    "20",
  ]);

  if (!result.success) {
    // If the search fails, assume no issue exists (safe to create).
    return false;
  }

  let rows: (AlertDedupRow & { state?: string })[];
  try {
    rows = JSON.parse(result.stdout) as (AlertDedupRow & { state?: string })[];
  } catch {
    return false;
  }
  const verified = await selectFleetAuthoredMatches(
    rows.filter((row) =>
      (row.body ?? "").includes(tag) &&
      (requiredLeadingMarker === undefined ||
        (row.body ?? "").startsWith(`${requiredLeadingMarker}\n`))
    ),
    `workflow-sync ${repo} ${tag}`,
    options,
    log,
    "the issue is raised — a tag anyone can type must not suppress a " +
      "workflow-sync issue for ever",
  );
  const specId = tag.match(/workflow-sync:(?:partial:)?([^ ]+) -->/)?.[1];
  for (const row of verified) {
    if (row.state !== "CLOSED" || !specId) return true;
    if (
      !await hasApplicabilityClosure(
        repo,
        row.number,
        specId,
        runner,
        options,
        log,
      )
    ) return true;
  }
  return false;
}

/**
 * Whether a partial match includes the Ubuntu guard gap. Only that gap needs
 * the rollout marker; any other gap keeps the plain tag deduplication.
 */
function hasUbuntuGuardGap(missingGroups: string[][]): boolean {
  return missingGroups.some((g) => g.includes(UBUNTU_SECURITY_CAPABILITY));
}

/** An open partial request, as read back from its own generated body. */
interface PartialCoverage {
  number: number;
  /** Paths on the `**Workflow file:**` line. */
  files: string[];
  /** Bullets under `### Capabilities not detected`. */
  bullets: string[];
  /** Paths the request covers for the Ubuntu guard. */
  guardFiles: string[];
}

const PARTIAL_TAG_PREFIX = "<!-- vibe-coder:workflow-sync:partial:";
const GUARD_JOBS_HEADING = "### Jobs needing the Ubuntu guard";

/** The body's lines outside fenced code blocks, so quoted markers do not count. */
function unfencedLines(body: string): string[] {
  const lines: string[] = [];
  let opener: FenceLine | null = null;
  for (const line of body.split(/\r?\n/)) {
    if (opener) {
      if (isClosingFence(line, opener)) opener = null;
    } else {
      opener = parseFenceLine(line);
      if (!opener) lines.push(line.trimEnd());
    }
  }
  return lines;
}

/** Read what a partial request covers; `undefined` when it is not one. */
function parsePartialCoverage(
  number: number,
  body: string,
): PartialCoverage | undefined {
  const lines = unfencedLines(body);
  if (
    !lines.some((l) => l.startsWith(PARTIAL_TAG_PREFIX) && l.endsWith("-->"))
  ) {
    return undefined;
  }
  const codeSpans = (text: string) =>
    [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
  const section = (heading: string): string[] | undefined => {
    const start = lines.indexOf(heading);
    if (start < 0) return undefined;
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((l) => l.startsWith("#"));
    return (end < 0 ? rest : rest.slice(0, end)).filter((l) =>
      l.startsWith("- ")
    );
  };
  const files = codeSpans(
    lines.find((l) => l.startsWith("**Workflow file:**")) ?? "",
  );
  // The marker rule applies to the guard here too: a request carrying an
  // outdated rollout does not cover the current one. Bodies without the jobs
  // section cover the guard for the files they name.
  const guardFiles = !body.startsWith(`${UBUNTU_SECURITY_ROLLOUT_MARKER}\n`)
    ? []
    : section(GUARD_JOBS_HEADING)?.flatMap((l) => codeSpans(l).slice(0, 1)) ??
      files;
  return {
    number,
    files,
    bullets: section("### Capabilities not detected") ?? [],
    guardFiles,
  };
}

/** Every open fleet-authored partial request; throws when it cannot be read. */
async function readOpenPartialCoverage(
  repo: string,
  runner: (cmd: string[]) => Promise<CommandOutput>,
  options: AlertDedupAuthorOptions,
  log: (message: string) => void,
): Promise<PartialCoverage[]> {
  const result = await runner([
    "gh",
    "issue",
    "list",
    "--repo",
    repo,
    "--state",
    "open",
    "--search",
    `"vibe-coder:workflow-sync:partial" in:body`,
    "--json",
    ALERT_DEDUP_JSON_FIELDS,
    "--limit",
    "200",
  ]);
  if (!result.success) {
    throw new Error(result.stderr || "gh issue list reported no reason");
  }
  const rows = JSON.parse(result.stdout) as AlertDedupRow[];
  const verified = await selectFleetAuthoredMatches(
    rows.filter((row) => (row.body ?? "").includes(PARTIAL_TAG_PREFIX)),
    `workflow-sync ${repo} open partial requests`,
    options,
    log,
    "none counts as covering a gap",
  );
  return verified.flatMap((row) =>
    parsePartialCoverage(row.number, row.body ?? "") ?? []
  );
}

/** The issues covering one capability on every path, or `undefined`. */
function coveringIssues(
  coverage: readonly PartialCoverage[],
  bullet: string,
  paths: readonly string[],
  pathsOf: (issue: PartialCoverage) => string[],
): number[] | undefined {
  const listing = coverage.filter((c) => c.bullets.includes(bullet));
  const numbers = new Set<number>();
  for (const path of paths) {
    const found = listing.find((c) => pathsOf(c).includes(path));
    if (!found) return undefined;
    numbers.add(found.number);
  }
  return numbers.size > 0 ? [...numbers] : undefined;
}

/** One capability as the body's bullet; coverage compares this exact text. */
function capabilityBullet(spec: WorkflowSpec, group: string[]): string {
  const label = capabilityLabelForGroup(spec, group);
  const patterns = group.map((p) => `\`${p}\``).join(", ");
  return group.length === 1
    ? `- ${label} (${patterns})`
    : `- ${label} (any of: ${patterns})`;
}

/** A capability an open request already asks for. */
interface TrackedCapability {
  group: string[];
  issues: number[];
}

const issueRefs = (numbers: readonly number[]) =>
  numbers.map((n) => `#${n}`).join(", ");

/** Build the issue title for a missing workflow. */
function issueTitle(spec: WorkflowSpec): string {
  return `Add ${spec.name} workflow`;
}

/** Build the issue title for a partially matching workflow. */
function issueTitlePartial(spec: WorkflowSpec): string {
  return `Complete ${spec.name} workflow`;
}

/** Human-readable category label used in issue bodies. */
function categoryLabel(spec: WorkflowSpec): string {
  return spec.category === "security"
    ? "🔒 Security"
    : spec.category === "dependency-update"
    ? "📦 Dependency Updates"
    : "✅ Quality";
}

/**
 * Human-action guidance making a security spec's check *block* merges
 * (Issue #600).
 *
 * Security scans are the ones whose result must gate a merge, so only
 * `category: "security"` specs carry the section — a quality or
 * dependency-update recommendation gets an empty string and its body is
 * unchanged. The check name is derived from the spec's own template, so it
 * always matches what the workflow the issue recommends actually reports.
 *
 * Returned with a leading blank-line separator so callers can interpolate it
 * directly.
 */
function requiredCheckGuidance(spec: WorkflowSpec): string {
  if (spec.category !== "security") return "";
  const checkNames = checkNamesFromWorkflow(spec.template, specRepoPath(spec));
  return `\n${requiredStatusCheckSection(checkNames)}\n`;
}

/**
 * The rule the implementer applies to the YAML the body carries
 * (Issue #1824).
 *
 * The templates mark no value as repository-specific, so the body says so
 * outright rather than leaving the implementer to guess which strings are
 * placeholders — a guess that has produced hand-edited workflows the fleet's
 * own Actions audit then reports.
 */
export const COPY_VERBATIM_CLAUSE =
  "no value in it is repository-specific unless listed here, and nothing is " +
  "listed for this template";

/**
 * The rule covering the `uses:` pins, which are resolved when the issue is
 * filed rather than being the catalogue's frozen SHAs.
 */
export const COPY_PINS_AS_GIVEN_RULE =
  "The action pins above are already resolved to the highest release that has " +
  "aged past the fleet's supply-chain quarantine window (24 hours by " +
  "default) — copy them as given, and do not re-resolve, bump or reformat " +
  "them.";

/**
 * The file-scoped checks the committed workflow has to survive.
 *
 * Rendered from {@link WORKFLOW_FILE_CHECKS} rather than hand-copied, so a
 * check added to the audit reaches every workflow issue body the next sync
 * files.
 */
function workflowCheckSection(): string {
  const labels = WORKFLOW_FILE_CHECKS.map((check) => `- ${check.label}`)
    .join("\n");
  return `### Checks the committed file must pass

The file as committed must yield no finding from any of these checks:

${labels}`;
}

/**
 * Build the issue body for a missing Dependabot configuration (Issue #4904).
 *
 * Dependabot reads a single config (`.github/dependabot.yml` or `.yaml`), so
 * the body has the implementer merge this ecosystem's `updates` entry into an
 * existing file rather than replace it. A Dependabot configuration carries no
 * `uses:` pins and no workflow-file checks, so neither the pins rule nor the
 * checks section is rendered.
 */
function dependabotConfigIssueBody(
  spec: WorkflowSpec,
  pins: ResolvedPins,
): string {
  const tag = deduplicationTag(spec.id);
  const path = specRepoPath(spec);

  return `## ${spec.name}

**Category:** ${categoryLabel(spec)}
**Suggested filename:** \`${path}\`

### Why this configuration is needed

This repository is missing the **${spec.name}** Dependabot configuration. Adding it will improve the repository's dependency management.

### Suggested Dependabot configuration

\`\`\`yaml
${applyResolvedPins(spec.template, pins).trim()}
\`\`\`

### How to apply

1. Copy the YAML above **verbatim** — ${COPY_VERBATIM_CLAUSE}.
2. If \`${path}\` or \`${DEPENDABOT_CONFIG_YAML_PATH}\` already exists, add the \`updates\` entry from the template to that file's existing \`updates:\` list rather than replacing the file. A repository that needs several ecosystems keeps one \`version: 2\` file with one entry each. Otherwise save the template as \`${path}\`.
3. Push to the default branch.

---
*Raised automatically by VibeCoder workflow sync.*
${tag}`;
}

/**
 * Build the issue body for a missing workflow. A `dependabotConfig` spec gets
 * the Dependabot configuration body instead (Issue #4904); every other spec's
 * body names its `.github/workflows/` file.
 */
export function issueBody(
  spec: WorkflowSpec,
  pins: ResolvedPins,
  prerequisites = "",
): string {
  if (spec.dependabotConfig) return dependabotConfigIssueBody(spec, pins);
  const tag = deduplicationTag(spec.id);

  return `${
    spec.ubuntuSecurityGuard ? `${UBUNTU_SECURITY_ROLLOUT_MARKER}\n` : ""
  }## ${spec.name}

**Category:** ${categoryLabel(spec)}
**Suggested filename:** \`${specRepoPath(spec)}\`

### Why this workflow is needed

This repository is missing the **${spec.name}** GitHub Actions workflow. Adding this workflow will improve the repository's ${
    spec.category === "security"
      ? "security posture"
      : spec.category === "dependency-update"
      ? "dependency management"
      : "code quality"
  }.

### Suggested workflow template

\`\`\`yaml
${applyResolvedPins(spec.template, pins).trim()}
\`\`\`

### How to apply

1. Copy the YAML above **verbatim** — ${COPY_VERBATIM_CLAUSE}.
2. ${COPY_PINS_AS_GIVEN_RULE}
3. Save it as \`${specRepoPath(spec)}\` and push to the default branch.${
    spec.ubuntuSecurityGuard
      ? " Include the required guard asset below in the same commit, or land the asset first."
      : ""
  }

${
    spec.ubuntuSecurityGuard
      ? ubuntuSecurityAssetSection()
      : ""
  }${prerequisites}${workflowCheckSection()}
${requiredCheckGuidance(spec)}
---
*Raised automatically by VibeCoder workflow sync.*
${tag}`;
}

/**
 * The repo-relative path a partial match was found in (Issue #4904).
 *
 * A `dependabotConfig` spec's `foundIn` is already the full path; every other
 * spec's `foundIn` is a bare workflow filename.
 */
function partialFilePath(spec: WorkflowSpec, foundIn: string): string {
  return spec.dependabotConfig ? foundIn : `.github/workflows/${foundIn}`;
}

/** Each path as a code span, for a capability split across files. */
function filePathList(spec: WorkflowSpec, files: readonly string[]): string {
  return files.map((file) => `\`${partialFilePath(spec, file)}\``).join(", ");
}

/**
 * Build the issue body for a partially matching workflow.
 *
 * Highlights which capability groups were satisfied (and in which file) and
 * which were not detected, in capability-oriented language. The body
 * acknowledges that the auditor uses substring matching against a finite
 * list of expected patterns and may flag a workflow that is in fact
 * configured correctly via an unlisted alternative — so maintainers know
 * a "Capabilities not detected" entry is a *prompt to review*, not a
 * confirmed gap.
 *
 * `missingGroups` lists the detection-pattern groups for which no
 * alternative was found. Detected groups are derived as the spec's groups
 * minus the missing ones.
 */
export function issueBodyPartial(
  spec: WorkflowSpec,
  foundIn: string | readonly string[],
  missingGroups: string[][],
  pins: ResolvedPins,
  prerequisites = "",
  extra: {
    guardProblems?: PartialMatch["guardProblems"];
    tracked?: readonly TrackedCapability[];
  } = {},
): string {
  const tag = partialDeduplicationTag(spec.id);
  const tracked = extra.tracked ?? [];
  const missingSet = new Set(
    [...missingGroups, ...tracked.map((t) => t.group)].map((g) => g.join("|")),
  );
  const foundGroups = spec.detectionPatternGroups.filter(
    (g) => !missingSet.has(g.join("|")),
  );
  const formatGroup = (group: string[]) => capabilityBullet(spec, group);
  const foundList = foundGroups.length > 0
    ? foundGroups.map(formatGroup).join("\n")
    : "_None._";
  const missingList = missingGroups.length > 0
    ? missingGroups.map(formatGroup).join("\n")
    : "_None._";
  // Job names come from the repository's YAML, so each stays on one line.
  const jobLines = hasUbuntuGuardGap(missingGroups)
    ? (extra.guardProblems ?? []).map(({ file, problem }) =>
      `- \`${partialFilePath(spec, file)}\` — ${
        neutraliseCommentDelimiters(problem.replace(/\s+/g, " "))
      }`
    )
    : [];
  const jobsBlock = jobLines.length > 0
    ? `\n\n${GUARD_JOBS_HEADING}\n\n${jobLines.join("\n")}`
    : "";
  const trackedBlock = tracked.map((t) =>
    `\n\nTracked separately: ${capabilityLabelForGroup(spec, t.group)} (${
      issueRefs(t.issues)
    })`
  ).join("");
  const filePaths = filePathList(
    spec,
    typeof foundIn === "string" ? [foundIn] : foundIn,
  );
  // A Dependabot configuration has no `uses:` pins and no workflow-file checks.
  const pinsRule = spec.dependabotConfig ? "" : ` ${COPY_PINS_AS_GIVEN_RULE}`;
  const checksBlock = spec.dependabotConfig
    ? ""
    : `${workflowCheckSection()}\n`;

  return `${
    hasUbuntuGuardGap(missingGroups)
      ? `${UBUNTU_SECURITY_ROLLOUT_MARKER}\n`
      : ""
  }## ${spec.name} — Partial Match

**Category:** ${categoryLabel(spec)}
**Workflow file:** ${filePaths}

### Current status

The **${spec.name}** workflow appears to be partially configured in ${filePaths}. The auditor checks tool capabilities by substring-matching a finite list of expected patterns, so a "not detected" entry below may also mean the workflow is configured correctly via an alternative implementation that is not in the auditor's pattern list.${
    spec.ubuntuSecurityGuard
      ? " Ubuntu guard coverage is checked structurally for credentialed Ubuntu jobs, together with the script's current contents; a guard in another job cannot satisfy it."
      : ""
  } Please review before treating the gap as a real one — and close this issue as not-applicable if every capability is in fact present via an unlisted alternative.

### Capabilities detected

${foundList}

### Capabilities not detected

${missingList}${trackedBlock}${jobsBlock}

### Suggested workflow template

\`\`\`yaml
${applyResolvedPins(spec.template, pins).trim()}
\`\`\`

### How to complete

1. Review ${filePaths} and confirm whether each "not detected" capability above is genuinely missing or implemented via an alternative the auditor does not recognise.
2. If the capability is genuinely missing, add an implementation for it — copy the relevant step from the suggested template above **verbatim** (${COPY_VERBATIM_CLAUSE}), or use any equivalent configuration that performs the same capability.${pinsRule}
3. If every capability is in fact present via alternatives, close this issue as not-applicable. No workflow change is needed.
4. Otherwise, commit the additions to the default branch.${
    spec.ubuntuSecurityGuard
      ? " Include the required guard asset below in the same commit, or land the asset first."
      : ""
  }

${
    spec.ubuntuSecurityGuard
      ? ubuntuSecurityAssetSection()
      : ""
  }${prerequisites}${checksBlock}${requiredCheckGuidance(spec)}
---
*Raised automatically by VibeCoder workflow sync.*
${tag}`;
}

/**
 * Create an issue in the target repo for a missing workflow.
 *
 * @returns true if the issue was created, false if creation failed.
 */
async function createWorkflowIssue(
  repo: string,
  spec: WorkflowSpec,
  body: string,
  runner: (cmd: string[]) => Promise<CommandOutput>,
): Promise<boolean> {
  const title = issueTitle(spec);

  // Try to create with the "enhancement" label first.
  const withLabel = await runner([
    "gh",
    "issue",
    "create",
    "--repo",
    repo,
    "--title",
    title,
    "--body",
    body,
    "--label",
    "enhancement",
  ]);
  if (withLabel.success) return true;

  // If that fails (label may not exist), try without the label.
  const withoutLabel = await runner([
    "gh",
    "issue",
    "create",
    "--repo",
    repo,
    "--title",
    title,
    "--body",
    body,
  ]);
  return withoutLabel.success;
}

/**
 * Create an issue in the target repo for a partially matching workflow.
 *
 * @returns `gh`'s output (the new issue's URL), or `undefined` if creation
 *   failed.
 */
async function createPartialWorkflowIssue(
  repo: string,
  spec: WorkflowSpec,
  body: string,
  runner: (cmd: string[]) => Promise<CommandOutput>,
): Promise<string | undefined> {
  const title = issueTitlePartial(spec);

  // Try to create with the "enhancement" label first.
  const withLabel = await runner([
    "gh",
    "issue",
    "create",
    "--repo",
    repo,
    "--title",
    title,
    "--body",
    body,
    "--label",
    "enhancement",
  ]);
  if (withLabel.success) return withLabel.stdout;

  // If that fails (label may not exist), try without the label.
  const withoutLabel = await runner([
    "gh",
    "issue",
    "create",
    "--repo",
    repo,
    "--title",
    title,
    "--body",
    body,
  ]);
  return withoutLabel.success ? withoutLabel.stdout : undefined;
}

/**
 * Adapt the setup runner to the resolver's `runFn` shape.
 *
 * Two faults this has to avoid, both of which would be silent:
 *
 * - **The lookup must be bounded.** `createSetupRunCommand` sends `gh` to
 *   `spawnGh` without a signal, and `spawnGh` applies a deadline only when
 *   one is given — so nothing else on this path times the call out, and a
 *   wedged `gh api` would hang the whole sync. The resolver's own
 *   `timeoutSeconds` is honoured here instead, and a call that overruns it
 *   is reported as a failure so the action falls back with a logged reason.
 * - **The reason must survive.** A failed process is reported as a runner
 *   error carrying its `stderr`, not as a zero-output non-zero exit: the
 *   resolver's non-zero branch rebuilds its message from the exit code alone
 *   and would throw away "gh: not found" or an HTTP 403, which is exactly
 *   what the `[workflow-sync] pin resolution failed:` line is read for.
 */
export function pinResolverRunFn(
  runner: (cmd: string[]) => Promise<CommandOutput>,
): ActionPinResolverDeps["runFn"] {
  return async (cmd: string[], timeoutSeconds: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<CommandOutput>((resolve) => {
      timer = setTimeout(
        () =>
          resolve({
            success: false,
            stdout: "",
            stderr: `timed out after ${timeoutSeconds}s`,
          }),
        timeoutSeconds * 1000,
      );
    });
    try {
      const result = await Promise.race([runner(cmd), budget]);
      if (!result.success) {
        return {
          ok: false,
          error: new Error(result.stderr || "the command reported no reason"),
        };
      }
      return { ok: true, value: { exitCode: 0, output: result.stdout } };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

/** The runner every `gh` call in a sync goes through. */
function syncRunner(
  options: WorkflowSyncOptions,
): (cmd: string[]) => Promise<CommandOutput> {
  return options.runCommand ?? createSetupRunCommand(options.ghConfigDir);
}

/** The diagnostics sink a sync writes its skips and fallbacks to. */
function syncLog(options: WorkflowSyncOptions): (message: string) => void {
  return options.log ?? ((message: string) => console.warn(message));
}

/** The resolver used when the caller injects none. */
function defaultPinResolver(
  runner: (cmd: string[]) => Promise<CommandOutput>,
  log: (message: string) => void,
): PinResolver {
  return () => resolveActionPins({ runFn: pinResolverRunFn(runner), log });
}

/**
 * Build the once-per-sync pin lookup a body render calls.
 *
 * The returned function memoises the resolution — the pins do not vary by
 * repository, so a fleet-wide sync resolves the catalogue once — and is
 * **lazy**, so a run that renders no body (a dry run, or a repo whose issues
 * have all been filed already) issues no `gh` call at all.
 */
function createPinLookup(
  options: WorkflowSyncOptions,
  runner: (cmd: string[]) => Promise<CommandOutput>,
  log: (message: string) => void,
): () => Promise<ResolvedPins> {
  const resolve = memoisePinResolver(
    options.resolvePins ?? defaultPinResolver(runner, log),
  );
  return async () => (await resolve()).pins;
}

/** Wrap a resolver so it runs at most once, however many bodies are rendered. */
function memoisePinResolver(resolve: PinResolver): PinResolver {
  let inFlight: Promise<ResolvedActionPins> | undefined;
  return () => (inFlight ??= resolve());
}

/** One line naming a spec the sync skipped, and why — a skip is never silent. */
function skipReason(
  repo: string,
  specId: string,
  stage: string,
  err: unknown,
): string {
  const message = err instanceof Error ? err.message : String(err);
  return `[workflow-sync] ${repo}: skipped ${specId} — ${stage} failed: ${message}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Synchronise workflows for a single repository.
 *
 * 1. Detect languages in the repo
 * 2. Audit existing workflows against expected specs
 * 3. Reconcile trusted requests with absent root markers; fail the sync if
 *    reconciliation fails
 * 4. For each missing workflow, check for existing issues and create if needed
 *
 * @param repo - Repository in "owner/repo" format.
 * @param options - Optional configuration for command execution.
 * @returns Sync result for the repository.
 */
export async function syncWorkflowsForRepo(
  repo: string,
  options: WorkflowSyncOptions = {},
): Promise<WorkflowSyncResult> {
  const runner = syncRunner(options);
  const log = syncLog(options);
  const langOpts: LanguageDetectorOptions = {
    runCommand: runner,
    ghConfigDir: options.ghConfigDir,
  };
  const auditOpts: WorkflowAuditOptions = {
    runCommand: runner,
    ghConfigDir: options.ghConfigDir,
    localRepoPath: options.localRepoPath,
  };
  // Lazy and memoised: resolved once, immediately before the first body this
  // sync renders, and never at all when nothing is filed (Issue #1824).
  const pins = createPinLookup(options, runner, log);

  // Step 1: Detect languages
  let languages: RepoLanguages;
  try {
    const langResult = await detectRepoLanguages(repo, langOpts);
    if (!langResult.ok) {
      return {
        ok: false,
        repo,
        languages: [],
        present: 0,
        issuesRaised: 0,
        issuesSkipped: 0,
        partial: 0,
        partialIssuesRaised: 0,
        partialIssuesSkipped: 0,
        error: langResult.error,
      };
    }
    languages = langResult.value;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      repo,
      languages: [],
      present: 0,
      issuesRaised: 0,
      issuesSkipped: 0,
      partial: 0,
      partialIssuesRaised: 0,
      partialIssuesSkipped: 0,
      error: `Language detection failed: ${message}`,
    };
  }

  // Step 2: Audit workflows
  let audit: WorkflowAuditResult;
  try {
    const auditResult = await auditRepoWorkflows(repo, languages, auditOpts);
    if (!auditResult.ok) {
      return {
        ok: false,
        repo,
        languages: languages.detected.map((d) => d.language),
        present: 0,
        issuesRaised: 0,
        issuesSkipped: 0,
        partial: 0,
        partialIssuesRaised: 0,
        partialIssuesSkipped: 0,
        error: auditResult.error,
      };
    }
    audit = auditResult.value;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      repo,
      languages: languages.detected.map((d) => d.language),
      present: 0,
      issuesRaised: 0,
      issuesSkipped: 0,
      partial: 0,
      partialIssuesRaised: 0,
      partialIssuesSkipped: 0,
      error: `Workflow audit failed: ${message}`,
    };
  }

  // Reconcile obsolete generated requests even when this audit has no gaps.
  // The successful audit already carries the root-marker applicability result.
  try {
    const reconciled = await reconcileInapplicableWorkflowIssues(
      repo,
      audit.notApplicable.map((spec) => spec.id),
      {
        runCommand: runner,
        closedBy: "setup workflow-sync",
        dryRun: options.dryRun,
        fleetAuthors: options.fleetAuthors,
        log,
      },
    );
    if (!reconciled.ok) {
      return {
        ok: false,
        repo,
        languages: audit.languages,
        present: audit.present.length,
        issuesRaised: 0,
        issuesSkipped: 0,
        partial: audit.partial.length,
        partialIssuesRaised: 0,
        partialIssuesSkipped: 0,
        error: `Workflow issue reconciliation failed: ${reconciled.error}`,
      };
    }
    for (const candidate of reconciled.value.closed) {
      log(
        `[workflow-sync] ${
          options.dryRun ? "Would close" : "Closed"
        } #${candidate.number} (${candidate.specId}): root project marker absent`,
      );
    }
    if (reconciled.value.failures.length > 0) {
      const reasons = reconciled.value.failureReasons.join("; ");
      return {
        ok: false,
        repo,
        languages: audit.languages,
        present: audit.present.length,
        issuesRaised: 0,
        issuesSkipped: 0,
        partial: audit.partial.length,
        partialIssuesRaised: 0,
        partialIssuesSkipped: 0,
        error:
          `Failed to close ${reconciled.value.failures.length} inapplicable workflow issue(s): ${reasons}`,
      };
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      repo,
      languages: audit.languages,
      present: audit.present.length,
      issuesRaised: 0,
      issuesSkipped: 0,
      partial: audit.partial.length,
      partialIssuesRaised: 0,
      partialIssuesSkipped: 0,
      error: `Workflow issue reconciliation failed: ${message}`,
    };
  }

  // Step 3: Raise issues for missing workflows
  let issuesRaised = 0;
  let issuesSkipped = 0;
  let partialIssuesRaised = 0;
  let partialIssuesSkipped = 0;

  // Each read at most once, and only when a partial would otherwise be raised.
  let coverageRead: Promise<PartialCoverage[]> | undefined;
  let prRead: Promise<Map<string, number>> | undefined;
  const openCoverage = () =>
    coverageRead ??= readOpenPartialCoverage(repo, runner, options, log);
  const openPrPaths = () =>
    prRead ??= openFleetPrPaths(repo, async (args) => {
      const result = await runner(["gh", ...args]);
      if (!result.success) {
        throw new Error(result.stderr || "gh pr list reported no reason");
      }
      return result.stdout;
    }, { ...options, log });

  if (!options.dryRun) {
    try {
      await fileIssues();
    } catch (err) {
      // Only a pin fault reaches here — every per-spec failure is caught and
      // logged inside. It is fleet-wide and deterministic, so it is reported
      // as this repo's failure (the CLI prints it and exits non-zero) rather
      // than filing a stale template or quietly filing nothing.
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        repo,
        languages: audit.languages,
        present: audit.present.length,
        issuesRaised,
        issuesSkipped,
        partial: audit.partial.length,
        partialIssuesRaised,
        partialIssuesSkipped,
        error: `Workflow issue rendering failed: ${message}`,
      };
    }
  } else {
    // Dry run: count all missing and partial as would-be-raised. Each spec is
    // counted, even where a real run would group it or leave it to a PR.
    issuesRaised = audit.missing.length;
    partialIssuesRaised = audit.partial.length;
  }

  return {
    ok: true,
    repo,
    languages: audit.languages,
    present: audit.present.length,
    issuesRaised,
    issuesSkipped,
    partial: audit.partial.length,
    partialIssuesRaised,
    partialIssuesSkipped,
  };

  /** The App set-up a selected workflow's issue must name (Issue #5861). */
  async function prerequisites(spec: WorkflowSpec): Promise<string> {
    const path = selectedAppPath(
      repo,
      spec.suggestedFilename,
      options.appTokenWorkflows ?? [],
    );
    if (!path) return "";
    const branch = await readDefaultBranch(repo, runner);
    return `${appTokenPrerequisites(repo, spec, path, branch)}\n\n`;
  }

  /**
   * Raise one issue per missing spec, then one per partial gap not already
   * requested.
   */
  async function fileIssues(): Promise<void> {
    for (const spec of audit.missing) {
      let exists: boolean;
      try {
        exists = await issueExistsByTag(
          repo,
          deduplicationTag(spec.id),
          runner,
          options,
          log,
          spec.ubuntuSecurityGuard ? UBUNTU_SECURITY_ROLLOUT_MARKER : undefined,
        );
      } catch (err) {
        // One spec's dedup search must not block the others, but a skip is
        // never silent (Issue #1824).
        log(skipReason(repo, spec.id, "dedup search", err));
        continue;
      }
      if (exists) {
        issuesSkipped++;
        continue;
      }

      // Rendered outside the `catch`: a pin fault is fleet-wide, not one
      // spec's, and `applyResolvedPins` throws on a malformed pin by design
      // (Issue #1823) — swallowing that would file a stale template or
      // nothing at all, silently.
      const body = issueBody(
        specForRepo(repo, spec, options.appTokenWorkflows ?? []),
        await pins(),
        await prerequisites(spec),
      );
      try {
        if (await createWorkflowIssue(repo, spec, body, runner)) {
          issuesRaised++;
        }
      } catch (err) {
        log(skipReason(repo, spec.id, "issue creation", err));
      }
    }

    // Step 4: Raise issues for partially matching workflows
    for (const partialMatch of audit.partial) {
      await filePartial(partialMatch);
    }
  }

  /** Raise the part of one partial gap that nothing open already covers. */
  async function filePartial(
    partialMatch: PartialMatch,
  ): Promise<void> {
    const spec = partialMatch.spec;
    const requested = (groups: string[][]) =>
      issueExistsByTag(
        repo,
        partialDeduplicationTag(spec.id),
        runner,
        options,
        log,
        hasUbuntuGuardGap(groups) ? UBUNTU_SECURITY_ROLLOUT_MARKER : undefined,
      );
    const foundIn = [
      partialMatch.foundIn,
      ...(partialMatch.alsoFoundIn ?? []),
    ];
    const paths = foundIn.map((file) => partialFilePath(spec, file));
    const guardPaths = [
      ...new Set(
        (partialMatch.guardProblems ?? []).map((p) =>
          partialFilePath(spec, p.file)
        ),
      ),
    ];

    const remaining: string[][] = [];
    const tracked: TrackedCapability[] = [];
    let stage = "partial dedup search";
    try {
      if (await requested(partialMatch.missingGroups)) {
        partialIssuesSkipped++;
        return;
      }

      stage = "open request search";
      const coverage = await openCoverage();
      for (const group of partialMatch.missingGroups) {
        const guard = hasUbuntuGuardGap([group]);
        const issues = coveringIssues(
          coverage,
          capabilityBullet(spec, group),
          guard ? guardPaths : paths,
          (c) => guard ? c.guardFiles : c.files,
        );
        if (issues) tracked.push({ group, issues });
        else remaining.push(group);
      }
      if (remaining.length === 0) {
        partialIssuesSkipped++;
        const numbers = [...new Set(tracked.flatMap((t) => t.issues))];
        log(
          `[workflow-sync] ${repo}: ${spec.id} gap already tracked by ${
            issueRefs(numbers)
          }`,
        );
        return;
      }
      // Without the guard the remaining gap takes the plain tag rule.
      stage = "partial dedup search";
      if (!hasUbuntuGuardGap(remaining) && await requested(remaining)) {
        partialIssuesSkipped++;
        return;
      }

      stage = "open PR search";
      const prPaths = await openPrPaths();
      const needed = new Set([
        ...(remaining.some((g) => !hasUbuntuGuardGap([g])) ? paths : []),
        ...(hasUbuntuGuardGap(remaining) ? guardPaths : []),
      ]);
      // The map names the lowest PR per file, so only one PR holding them all
      // counts; anything less certain is filed.
      const prs = new Set([...needed].map((path) => prPaths.get(path)));
      const [pr] = prs;
      if (prs.size === 1 && pr !== undefined) {
        partialIssuesSkipped++;
        log(`[workflow-sync] ${repo}: ${spec.id} gap left to open PR #${pr}`);
        return;
      }
    } catch (err) {
      log(skipReason(repo, spec.id, stage, err));
      return;
    }

    const rendered = specForRepo(repo, spec, options.appTokenWorkflows ?? []);
    const body = issueBodyPartial(
      // A guard tracked elsewhere brings no asset section with this request.
      tracked.some((t) => hasUbuntuGuardGap([t.group]))
        ? { ...rendered, ubuntuSecurityGuard: false }
        : rendered,
      foundIn,
      remaining,
      await pins(),
      await prerequisites(spec),
      { guardProblems: partialMatch.guardProblems, tracked },
    );
    try {
      const created = await createPartialWorkflowIssue(
        repo,
        spec,
        body,
        runner,
      );
      if (created === undefined) return;
      partialIssuesRaised++;
      const number = Number(created.match(/\/issues\/(\d+)/)?.[1]);
      const entry = parsePartialCoverage(number, body);
      if (number && entry) (await openCoverage()).push(entry);
    } catch (err) {
      log(skipReason(repo, spec.id, "partial issue creation", err));
    }
  }
}

/**
 * Synchronise workflows across all configured repositories.
 *
 * @param repos - Array of repo strings in "owner/repo" format.
 * @param options - Optional configuration for command execution.
 * @returns Array of sync results, one per repo.
 */
export async function syncWorkflowsForAllRepos(
  repos: string[],
  options: WorkflowSyncOptions = {},
): Promise<WorkflowSyncResult[]> {
  const results: WorkflowSyncResult[] = [];
  // The pins do not vary by repository, so the whole fleet-wide sync shares
  // one lazily-resolved catalogue: at most one resolution per call, and none
  // when no body is rendered (Issue #1824).
  const sharedResolve = memoisePinResolver(
    options.resolvePins ??
      defaultPinResolver(syncRunner(options), syncLog(options)),
  );
  const base: WorkflowSyncOptions = { ...options, resolvePins: sharedResolve };
  for (const repo of repos) {
    if (!repo) continue;
    // Derive a per-repo `localRepoPath` from `workDir` when the caller
    // hasn't already set one explicitly (Issue #1811). Each repo lives
    // under `<workDir>/<repoName>` (matches `gitignore_sync.ts`).
    const perRepoOptions: WorkflowSyncOptions =
      options.localRepoPath !== undefined ? base : (options.workDir
        ? {
          ...base,
          localRepoPath: `${options.workDir}/${repo.split("/").pop() ?? repo}`,
        }
        : base);
    const result = await syncWorkflowsForRepo(repo, perRepoOptions);
    results.push(result);
  }
  return results;
}
