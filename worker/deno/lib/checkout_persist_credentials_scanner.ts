/**
 * Native checkout-persist-credentials pre-filer for the
 * github-actions-audit template (Issue #2845, gap from #2834).
 *
 * Deterministically flags every `actions/checkout` step that does **not**
 * set `persist-credentials: false`, in a job that gives no static signal
 * of needing the persisted checkout token. This is the native,
 * deterministic counterpart to the long-documented but never-implemented
 * v3-slot prompt check #23 (Issue #2354): `docs/GITHUB-ACTIONS-AUDIT-SCAN.md`
 * records it as covered, but no prompt version or scanner ever filed it.
 *
 * The danger: by default `actions/checkout` writes the workflow's
 * `GITHUB_TOKEN` into `.git/config` as an `http.extraheader` auth value,
 * where any later step in the job — including a compromised dependency or
 * an injected script — can read it. A build/test/lint/package job rarely
 * needs that persisted credential, so `persist-credentials: false` removes
 * the credential from disk and shrinks the blast radius.
 *
 * Precision over recall (mirroring the sibling pre-filers): a job that
 * gives a static signal it needs the checkout token is **skipped**, not
 * flagged. The signals are:
 *
 *   - any `run:` text invoking `git push`/`fetch`/`pull`/`submodule`/
 *     `clone`/`remote` (the persisted credential's purpose),
 *   - any `run:` text invoking `semgrep ci`: on a pull request it runs
 *     `git fetch origin` for the head commit, which a private repository
 *     refuses without the token (Issue #6292),
 *   - any `uses:` referencing a known git-writing / push action (including
 *     `ad-m/github-push-action` with `ssh: true` and
 *     `jamesives/github-pages-deploy-action` with `ssh-key: true`),
 *   - the checkout step itself requesting `submodules:` (truthy), which
 *     needs the credential to fetch private submodules,
 *   - the checkout step itself setting `ssh-key` (non-empty), which keeps
 *     the key in the git config for later SSH pushes/fetches.
 *
 * The nuanced "a push cannot quite be ruled out" cases are left to the LLM
 * prompt, which can hedge in prose. The native scanner files only the
 * unambiguous build/test/lint jobs.
 *
 * Stable id is `BP-PERSIST-CREDS-<workflow-basename>` — **one finding per
 * workflow file**, not per checkout step (Issue #2221). Every offending
 * step in the file is listed in the one finding's body, because the fix
 * for all of them is the same edit to the same file: three lines under
 * each `actions/checkout`. The per-step shape filed three issues for one
 * `ci.yml`, producing three claims, three Claude invocations and three
 * PRs into the same branch, of which only the first had anything to
 * change. `BP-TRIGGER-<workflow-basename>` already uses per-file ids.
 *
 * The `BP-` prefix is required: `idle_task_snapshot.listKnownOpenFindingIds`
 * defaults `idPrefix` to `BP-`, so a non-`BP-` id silently breaks dedup and
 * the LLM re-files.
 *
 * Migration (Issue #2221): a repository that already carries an open
 * per-step `BP-PERSIST-CREDS-<workflow>-<job>-<step-index>` issue for a
 * file is left alone — the legacy id counts as covering the new per-file
 * id, so the reshape does not re-file against repositories mid-flight.
 * In-source `best-practice-ignore` markers written against a legacy
 * per-step id keep suppressing that step for the same reason.
 *
 * Severity is `medium` — a hardening gap that weakens the posture but is
 * not directly exploitable on its own (matches the documented band).
 *
 * Pure aside from reading the already-parsed/raw `WorkflowFile` — callers
 * read the files via `readWorkflowFiles`. Never throws on malformed input.
 *
 * Australian English throughout (behaviour, organisation, authorised).
 */

import { runsSemgrepCi } from "./semgrep_ci_command.ts";
import { humanWaiverAdvice } from "./suppression_comments.ts";
import {
  selectLiveSteps,
  type WorkflowFile,
  type WorkflowFindingSeverity,
} from "./workflow_scan_common.ts";

/** Matches an `actions/checkout` reference (any ref, case-insensitive). */
const CHECKOUT_USES = /^actions\/checkout(?:@.*)?$/i;

/**
 * `run:` invocations that consume the persisted checkout credential. A
 * job containing one of these is assumed to need `persist-credentials`
 * and is skipped (precision over recall). `\bgit\s+…` matches the bare
 * git sub-commands; the patterns are linear (no nested quantifiers) so
 * adversarial workflow content cannot trigger catastrophic backtracking.
 */
const GIT_CREDENTIAL_RUN =
  /\bgit\s+(?:-[^\s]+\s+)*(?:push|fetch|pull|submodule|clone|remote)\b/;

/**
 * The list holds actions that push using the checkout credential. A job
 * invoking one is skipped. Compared against the action coordinate (the
 * `uses:` value without its `@ref`), lower-cased.
 *
 * `peter-evans/create-pull-request` is deliberately absent: it sets up its
 * own credential from its `token`/`branch-token` input (default
 * `github.token`) before it touches the remote, so a job using it still gets
 * flagged when its checkout persists credentials. So is release-please-action
 * (`googleapis/…` and its old name `google-github-actions/…`): it does all its
 * work through the GitHub API with its own `token` input (default
 * `github.token`) and never runs git, so the checkout credential plays no part
 * and a job using it is still flagged.
 *
 * Each remaining entry was audited against the pinned action's source
 * (Issue #4869) and kept only because it runs a plain `git push origin` that
 * relies on the checkout's persisted credential:
 * `stefanzweifel/git-auto-commit-action` (`git push origin …`) and
 * `endbug/add-and-commit` (its `github_token` input is documented as not used
 * to make commits). The others were removed because each authenticates with
 * its own token and never reads the persisted one, so a job using them is
 * flagged when its checkout persists credentials:
 * `peaceiris/actions-gh-pages` (clones and pushes through
 * a separate work tree using `github_token`/`personal_token`/`deploy_key`)
 * and `crazy-max/ghaction-github-pages` (clones and pushes to a URL built
 * from `GITHUB_TOKEN`/`GH_PAT`).
 *
 * Two actions are **conditional** signals, handled by
 * {@link SSH_PUSH_ACTION_INPUTS} rather than listed here. Each has an SSH mode
 * that pushes with the key `actions/checkout` persisted from its `ssh-key`
 * input, so that mode is a signal; its other modes authenticate with their own
 * token or key and are flagged:
 * `ad-m/github-push-action` (`with.ssh: true` pushes to
 * `git@<host>:<repo>.git` and has no SSH key input of its own; its HTTPS mode
 * requires its `token` input and ignores the persisted credential), and
 * `jamesives/github-pages-deploy-action` (`with.ssh-key: true` reuses the SSH
 * key a previous checkout step configured; its `token`/`ssh-key` modes carry
 * their own credential).
 *
 * `cycjimmy/semantic-release-action` is instead covered by the checkout-level
 * `ssh-key` signal ({@link checkoutSetsSshKey}): semantic-release first tries
 * `git push` against the origin URL — which checkout sets to
 * `git@<host>:<repo>.git` and persists `core.sshCommand` for when given
 * `ssh-key` — and only falls back to its `GITHUB_TOKEN`/`GH_TOKEN` URL if that
 * dry run fails. A job whose checkout sets `ssh-key` is therefore skipped at
 * the checkout step; a token-only semantic-release job is flagged.
 */
export const CREDENTIAL_USING_ACTIONS: readonly string[] = Object.freeze([
  "stefanzweifel/git-auto-commit-action",
  "endbug/add-and-commit",
]);

const CREDENTIAL_USING_SET: ReadonlySet<string> = new Set(
  CREDENTIAL_USING_ACTIONS,
);

/**
 * Actions whose SSH mode relies on the SSH key `actions/checkout` persisted
 * from its `ssh-key` input rather than on an own credential. Each maps the
 * action coordinate to the `with:` input whose boolean `true` (or the string
 * `"true"`) turns that mode on. In any other mode the action authenticates
 * with its own token or key and is not a signal.
 */
const SSH_PUSH_ACTION_INPUTS: ReadonlyMap<string, string> = new Map([
  ["ad-m/github-push-action", "ssh"],
  ["jamesives/github-pages-deploy-action", "ssh-key"],
]);

/** The `uses:` value without its `@ref`, lower-cased — the action coordinate. */
function actionCoordinate(uses: string): string {
  const at = uses.indexOf("@");
  return (at >= 0 ? uses.slice(0, at) : uses).trim().toLowerCase();
}

/** One offending `actions/checkout` step inside a workflow file. */
export interface CheckoutPersistCredentialsStep {
  /** Job name the step belongs to. */
  job: string;
  /** 0-based index of the step within the job's `steps` array. */
  stepIndex: number;
  /** Best-effort 1-based line of the step's `uses:` declaration. */
  line: number;
}

/**
 * A checkout-persist-credentials finding for one workflow **file** —
 * every offending checkout step in that file is listed in {@link steps}.
 */
export interface CheckoutPersistCredentialsFinding {
  /** Stable id `BP-PERSIST-CREDS-<basename>` (one per workflow file). */
  findingId: string;
  /** Repo-relative workflow path, e.g. `.github/workflows/ci.yml`. */
  workflowPath: string;
  /** Every offending checkout step in this file, in file order. */
  steps: readonly CheckoutPersistCredentialsStep[];
  /** Always `medium` — a hardening gap, not a direct exploit. */
  severity: WorkflowFindingSeverity;
  /** Issue title (carries the severity emoji prefix). */
  title: string;
  /** File the finding is raised against (the workflow path). */
  file: string;
  /** Best-effort 1-based line of the **first** offending `uses:`. */
  lines: number;
  /** `## Why this matters` rationale. */
  whyItMatters: string;
  /** `## Suggested fix` guidance. */
  suggestedFix: string;
  /** `## Evidence` block. */
  evidence: string;
}

/** Options for {@link scanCheckoutPersistCredentials}. */
export interface ScanCheckoutPersistCredentialsOptions {
  /** Stable ids suppressed by prior triage — skip these findings. */
  suppressedIds?: Iterable<string>;
  /** Stable ids already open as findings — skip these findings. */
  knownOpenFindingIds?: Iterable<string>;
}

const MEDIUM_EMOJI = "🟠";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Slugify a path fragment into `[a-z0-9-]` for the stable id. */
function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Strip directory and extension from a workflow path → bare basename. */
function workflowBasename(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

/** Is this step a `uses: actions/checkout` step (any ref)? */
function isCheckoutStep(step: Record<string, unknown>): boolean {
  const uses = step["uses"];
  return typeof uses === "string" && CHECKOUT_USES.test(uses.trim());
}

/**
 * Is this checkout step already safe — i.e. its `with:` map sets
 * `persist-credentials: false`? A YAML 1.2 parser yields the boolean
 * `false`; a string `"false"` is honoured defensively. Any other value
 * (including `true`, a missing key, or a missing `with:` block) is not
 * safe.
 */
export function checkoutSetsPersistCredentialsFalse(
  step: Record<string, unknown>,
): boolean {
  const withBlock = step["with"];
  if (!isRecord(withBlock)) return false;
  const value = withBlock["persist-credentials"];
  if (value === false) return true;
  if (typeof value === "string" && value.trim().toLowerCase() === "false") {
    return true;
  }
  return false;
}

/** Does the checkout step request submodule fetching (truthy)? */
function checkoutWantsSubmodules(step: Record<string, unknown>): boolean {
  const withBlock = step["with"];
  if (!isRecord(withBlock)) return false;
  const value = withBlock["submodules"];
  if (value === true) return true;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "true" || v === "recursive";
  }
  return false;
}

/**
 * Is this step one of the SSH-push actions with its SSH-mode input truthy
 * (boolean `true` or the string `"true"`)? That mode pushes with the key
 * `actions/checkout` persisted, so it needs the credential; the action's
 * other modes authenticate with their own token or key and do not.
 */
function stepUsesSshPush(step: Record<string, unknown>): boolean {
  const uses = step["uses"];
  if (typeof uses !== "string") return false;
  const input = SSH_PUSH_ACTION_INPUTS.get(actionCoordinate(uses));
  if (input === undefined) return false;
  const withBlock = step["with"];
  if (!isRecord(withBlock)) return false;
  const value = withBlock[input];
  if (value === true) return true;
  return typeof value === "string" && value.trim().toLowerCase() === "true";
}

/**
 * Does the checkout step set an SSH key (`with.ssh-key` non-empty)? When it
 * does and the checkout persists credentials, the key stays in the git config
 * for later steps, so an SSH push/fetch in the same job relies on it — the
 * job needs the persisted credential and is skipped (Issue #4869 review:
 * semantic-release and the SSH modes of the SSH-push actions all push with
 * this key).
 */
function checkoutSetsSshKey(step: Record<string, unknown>): boolean {
  const withBlock = step["with"];
  if (!isRecord(withBlock)) return false;
  const value = withBlock["ssh-key"];
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Does any step in the job give a static signal that it needs the
 * persisted checkout credential? A `run:` git write/fetch invocation or
 * `semgrep ci`, a known credential-using action, or an SSH-mode push action
 * (`ad-m/github-push-action` with `ssh: true`,
 * `jamesives/github-pages-deploy-action` with `ssh-key: true`) means the job
 * legitimately keeps the credential, so its checkout steps are not flagged.
 *
 * Pure — no I/O. Exported for direct unit testing.
 */
export function jobNeedsCheckoutCredentials(
  steps: readonly unknown[],
): boolean {
  for (const step of steps) {
    if (!isRecord(step)) continue;

    const run = step["run"];
    if (
      typeof run === "string" &&
      (GIT_CREDENTIAL_RUN.test(run) || runsSemgrepCi(run))
    ) {
      return true;
    }

    const uses = step["uses"];
    if (typeof uses === "string") {
      const coordinate = actionCoordinate(uses);
      if (CREDENTIAL_USING_SET.has(coordinate)) return true;
      if (SSH_PUSH_ACTION_INPUTS.has(coordinate) && stepUsesSshPush(step)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Best-effort 1-based line numbers of every `uses: actions/checkout`
 * declaration in raw text, in file order. Used to anchor each finding's
 * citation to the matching checkout step.
 */
function checkoutUsesLines(lines: readonly string[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const m = line.match(/^\s*(?:-\s*)?uses:\s*(\S.*)$/);
    if (!m || !m[1]) continue;
    // Strip quotes / inline comment to get the bare coordinate.
    let value = m[1].trim();
    const quote = value[0];
    if (quote === '"' || quote === "'") {
      const end = value.indexOf(quote, 1);
      value = end > 0 ? value.slice(1, end) : value.slice(1);
    } else {
      const ws = value.search(/\s/);
      if (ws >= 0) value = value.slice(0, ws);
    }
    if (CHECKOUT_USES.test(value)) out.push(i + 1);
  }
  return out;
}

/**
 * The per-step id `BP-PERSIST-CREDS-<basename>-<job>-<step-index>` — the
 * id this family **filed** before Issue #2221 reshaped it to one finding
 * per workflow file.
 *
 * It is never filed as an issue again, but it stays the unit of the
 * smaller decisions: an open per-step issue covers its file (the #2221
 * migration), an in-source marker written against one still suppresses
 * its step, and the pre-PR changed-workflow gate reports per step so a
 * newly added offender is never masked by a pre-existing one
 * (`workflow_file_checks.ts`).
 */
export function persistCredentialsStepId(
  workflowPath: string,
  job: string,
  stepIndex: number,
): string {
  return `BP-PERSIST-CREDS-${slugify(workflowBasename(workflowPath))}-${
    slugify(job)
  }-${stepIndex}`;
}

/** The per-file stable id for a workflow path. */
function persistCredentialsId(workflowPath: string): string {
  return `BP-PERSIST-CREDS-${slugify(workflowBasename(workflowPath))}`;
}

/**
 * Scan every workflow file for `actions/checkout` steps lacking
 * `persist-credentials: false` and return one
 * {@link CheckoutPersistCredentialsFinding} per affected **file**, listing
 * every offending step in that file (Issue #2221 — the fix is one edit per
 * file, so it is one issue per file).
 *
 * Behaviour:
 *   - Only `kind === "workflow"` files are scanned — `jobs.*.steps[]` is a
 *     workflow concept (composite actions use `runs.steps`).
 *   - Unparseable workflows (parsed `null`) and non-record roots yield no
 *     finding.
 *   - A job giving a static signal it needs the credential (a `run:` git
 *     write/fetch, `semgrep ci`, a known push action, a
 *     `submodules:`-requesting checkout, or an `ssh-key`-setting checkout) is
 *     skipped entirely.
 *   - A checkout step that already sets `persist-credentials: false` is
 *     safe and never flagged.
 *   - A step suppressed by an in-source `best-practice-ignore:
 *     BP-PERSIST-CREDS-…` marker near its cited line — the per-file id or
 *     its legacy per-step id — is dropped from the listing; the file
 *     yields no finding once every offending step is suppressed.
 *   - A file whose per-file id appears in `suppressedIds` or
 *     `knownOpenFindingIds` yields no finding (the LLM / a prior run owns
 *     it), and so does a file that still carries an **open legacy
 *     per-step** id — the migration clause of Issue #2221.
 *
 * Findings are returned sorted by stable id for deterministic output.
 *
 * Pure aside from reading the already-parsed/raw `WorkflowFile` — callers
 * read the files via `readWorkflowFiles`.
 */
export function scanCheckoutPersistCredentials(
  files: readonly WorkflowFile[],
  opts: ScanCheckoutPersistCredentialsOptions = {},
): CheckoutPersistCredentialsFinding[] {
  const suppressed = new Set(opts.suppressedIds ?? []);
  const knownOpen = new Set(opts.knownOpenFindingIds ?? []);
  const findings: CheckoutPersistCredentialsFinding[] = [];

  for (const file of files) {
    if (file.kind !== "workflow") continue;
    if (!isRecord(file.parsed)) continue;
    const jobs = file.parsed.jobs;
    if (!isRecord(jobs)) continue;

    const rawLines = file.rawText.split("\n");
    const checkoutLines = checkoutUsesLines(rawLines);
    let checkoutSeen = 0;

    const offending: CheckoutPersistCredentialsStep[] = [];

    for (const [jobName, jobValue] of Object.entries(jobs)) {
      if (!isRecord(jobValue)) continue;
      const steps = jobValue.steps;
      if (!Array.isArray(steps)) continue;

      const jobNeedsCreds = jobNeedsCheckoutCredentials(steps);

      for (let stepIndex = 0; stepIndex < steps.length; stepIndex++) {
        const step = steps[stepIndex];
        if (!isRecord(step) || !isCheckoutStep(step)) continue;

        // Anchor the citation line to this checkout, then advance the
        // cursor regardless of whether the step is flagged.
        const line = checkoutLines[checkoutSeen] ?? 1;
        checkoutSeen++;

        // Safe already, or the job needs the credential → skip.
        if (checkoutSetsPersistCredentialsFalse(step)) continue;
        if (
          jobNeedsCreds || checkoutWantsSubmodules(step) ||
          checkoutSetsSshKey(step)
        ) {
          continue;
        }

        offending.push({ job: jobName, stepIndex, line });
      }
    }

    if (offending.length === 0) continue;
    offending.sort((a, b) => a.line - b.line);

    const findingId = persistCredentialsId(file.path);
    const live = selectLiveSteps(offending, {
      file,
      findingId,
      stepId: (s) => persistCredentialsStepId(file.path, s.job, s.stepIndex),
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
  steps: readonly CheckoutPersistCredentialsStep[],
): CheckoutPersistCredentialsFinding {
  const count = steps.length;
  const one = count === 1;
  const plural = one ? "step" : "steps";
  const stepList = steps
    .map((s) => `job \`${s.job}\` step ${s.stepIndex} (line ${s.line})`)
    .join(", ");

  return {
    findingId: id,
    workflowPath: file.path,
    steps,
    severity: "medium",
    title: `${MEDIUM_EMOJI} ` +
      (one
        ? "A checkout step persists credentials"
        : `${count} checkout steps persist credentials`) +
      ` (\`${file.path}\`)`,
    file: file.path,
    lines: steps[0]?.line ?? 1,
    whyItMatters:
      `\`${file.path}\` has ${count} \`actions/checkout\` ${plural} without ` +
      `\`persist-credentials: false\`: ${stepList}. By default checkout ` +
      "writes the workflow's `GITHUB_TOKEN` into `.git/config` as an auth " +
      "header, where any later step in the job — including a compromised " +
      "dependency or an injected script — can read it and act as the token. " +
      (one
        ? "That job shows no static sign of using the checkout credential"
        : "None of these jobs shows a static sign of using the checkout " +
          "credential") +
      ", and keeping it on disk only widens the blast radius of a " +
      "compromised step." +
      (one
        ? ""
        : ` All ${count} steps are fixed by the same edit to this one file, ` +
          "so they are one finding."),
    suggestedFix: "Add `persist-credentials: false` to " +
      (one
        ? "the checkout step listed above"
        : `each of the ${count} checkout steps listed above`) +
      " so the token is not written to disk:\n\n" +
      "```yaml\n      - uses: actions/checkout@<sha>\n" +
      "        with:\n          persist-credentials: false\n```\n\nIf a later " +
      "step in " + (one ? "that job" : "one of these jobs") +
      " genuinely uses the checkout credential (for example, to push, fetch " +
      "or fetch a private submodule), that step is a false positive. " +
      humanWaiverAdvice(
        id,
        "a listed step is such a false positive",
        "directly above that step's `uses:` line",
      ) +
      " Each step is waived on its own; the finding goes away once every " +
      "listed step is fixed or waived.",
    evidence: steps
      .map(
        (s) =>
          `\`${file.path}\`:${s.line} — job \`${s.job}\` step ${s.stepIndex} ` +
          "— `uses: actions/checkout` with no `persist-credentials: false`",
      )
      .join("\n"),
  };
}
