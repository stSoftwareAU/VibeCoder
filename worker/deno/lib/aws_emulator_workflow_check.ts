/**
 * Quality gate check: the AWS Emulator CloudFormation CI workflow (Issue #5110).
 *
 * `.github/workflows/aws-emulator.yml` deploys VibeCoder's own CloudFormation
 * templates into the official AWS Emulator. Its safety rests on a few
 * statically decidable properties, which these pure helpers verify so a
 * regression fails the unit test
 * `worker/deno/tests/issue_5110_aws_emulator_workflow_test.ts`, which runs in
 * the quality gate:
 *
 * - (a) a step invokes `infra/cloudformation/test-aws-emulator.sh` in command
 *   position (an `echo` or a comment does not count), and a failure of the
 *   script fails the job: the step's code (comment lines, as Bash reads them,
 *   dropped, but a `#` line inside a quoted word opened on an earlier line is
 *   code, Issue #5353) has no `|`, `;` or `&`, so nothing follows, pipes or
 *   backgrounds the call; the step consists only of an optional leading
 *   `set -euo pipefail` and then that one call as its last command, by the
 *   script's exact path (bare or `./`, alone or after `bash`/`sh`; a path that
 *   only ends in the script path is refused), so no `if`, `exit`, trailing
 *   `set`, second command, assignment prefix or look-alike can skip or replace
 *   it; no `working-directory` (step, job or workflow `defaults.run`) is set
 *   and every checkout in the test job sets only `persist-credentials` and
 *   `fetch-depth` in `with:`; no `!` or `if`/`while`/`until` word precedes the
 *   call, because `! ./script` turns a failure into success (PR #5276 review);
 *   and neither the job nor that step sets `continue-on-error` or an `if:` (PR
 *   #3478 review); and the step's effective shell (its `shell:`, else the job's
 *   or the workflow's `defaults.run.shell`) is unset or on an allowlist: `bash`
 *   or `sh`, then only `--noprofile`, `--norc` and `-e`/`-u`/`-x`/`-o <name>`
 *   options, then optionally `{0}`; `-c`, `-s`, `-n`, `-o noexec`, extra words,
 *   `true {0}` and the like could pass without running the body (PR #5276
 *   review); and neither the step, the job nor the workflow sets `env:`, since
 *   `SHELLOPTS=noexec` makes bash exit 0 without running the body and
 *   `BASH_ENV` runs code first;
 * - (b) a step runs `container/toolchains/aws-emulator.sh` (the pinned,
 *   checksum-verified install), a step runs `container/toolchains/aws-cli.sh`
 *   (the pinned aws-cli, not the runner's own), and a step installs
 *   `container/aws-emulator-run.sh`, all before the test step;
 * - (c) the job has no `services`, no step or volume mentions
 *   `/var/run/docker.sock`, and nothing references Floci;
 * - (d) `on.workflow_call` is present (quality.yml calls this workflow), and
 *   `on.pull_request` is absent: a standalone pull_request run is not part of
 *   quality.yml's gate; and top-level `concurrency` is absent, because a
 *   called workflow inherits its caller's group and its own would cancel
 *   siblings;
 * - (e) top-level `permissions.contents` is `read`;
 * - (f) every `actions/checkout` step sets `persist-credentials: false`.
 *
 * `checkQualityCallsAwsEmulator` checks the parsed quality.yml: a job calls
 * this workflow (`[gate-call]`) and the `gate` job needs it (`[gate-needs]`),
 * has `if: always()` (`[gate-always]`) and no soft `continue-on-error`
 * (`[gate-soft]`), and has a step that runs `.github/scripts/gate.sh` by its
 * exact path as its only command with `NEEDS_JSON: ${{ toJSON(needs) }}`, no
 * `if:` or soft `continue-on-error`, and a shell that runs the body, with no
 * other step but `actions/checkout` (`[gate-script]`). The checkout's `with:`
 * sets only `persist-credentials` and `fetch-depth`; the step's `env:` sets
 * only `NEEDS_JSON`; the gate job and the workflow set no `env:`; the gate job
 * sets no `container:`; and no `working-directory` (step, job or workflow
 * `defaults.run`) is set, since each can change which script runs or stop
 * bash running it.
 *
 * `checkContainerBuildRunsAwsEmulator` checks the parsed container-build.yml:
 * job `container` has a step that runs the reference command as `agent` in a
 * fresh container of the image just built (`[container-agent-run]`): one
 * `docker run` with `--user agent`, an `--entrypoint` ending in
 * `/test-aws-emulator.sh` and a `--volume` of
 * `${GITHUB_WORKSPACE}/infra/cloudformation:`, with its exit status intact (no
 * `|`, `;` or `&`, no `!`), no `continue-on-error`, an `if:` of only
 * `env.IMAGE_CHANGED == 'true'`, and an effective shell that runs the body. Job
 * `container` itself has no `continue-on-error` and no `if:`, since a skipped
 * or soft-failing job hides the run. Every checkout in job `container` sets
 * only `persist-credentials` and `fetch-depth` in `with:`, since `ref`,
 * `repository` and `path` change the tree built and mounted. It also checks the job that sets
 * `IMAGE_CHANGED`: job `container` needs `changes`; job `changes` exists, has
 * no `if:` or soft `continue-on-error`, and its `outputs.image` is exactly
 * `${{ steps.filter.outputs.image }}`; and its `id: filter` step has no `if:`
 * or soft `continue-on-error`, takes `BASE_SHA` and `HEAD_SHA` from the pull
 * request event, sets no other env but `EVENT_NAME`, has an effective shell
 * that runs the body, and has exactly the `FILTER_CODE` allowlist as its code
 * (ending in `.github/scripts/detect-image-changes.sh "$BASE_SHA"
 * "$HEAD_SHA"`). The filter step sets no `working-directory` (step, job
 * `changes` or workflow `defaults.run`), since it changes which script the
 * relative call runs. Job `changes` has no other step but `actions/checkout`
 * (with `with:` absent or only `persist-credentials` and `fetch-depth`, as
 * `ref`, `repository` and `path` change the checked-out tree) and no
 * `env:`, and the workflow sets no `env:`. Without these `IMAGE_CHANGED` may
 * not be `true`, so the image steps and the agent run skip and the required
 * check passes without the run.
 * The check is textual and does not prove that the script itself is sound.
 *
 * The image-gate rules for a job that builds or runs the image have one owner
 * here, `imageGatedJobProblems` and `imageGatedStepProblems`: job `container`
 * calls them, and so does the arm64 validator of Issue #6016
 * (`findArm64BuildViolations` in container_manifest.ts), so a repair to the
 * gate lands once.
 *
 * Each finding names its invariant in square brackets, e.g. `[test-step]`.
 *
 * No I/O: callers parse the YAML and pass the parsed value in.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import {
  shellSegments,
  statusPreservingCommandIndex,
} from "./shell_command_words.ts";
import { defaultShell } from "./aws_emulator_in_ci_check.ts";

/** The test script the workflow must run in command position. */
export const SCRIPT_PATH = "infra/cloudformation/test-aws-emulator.sh";
/** The pinned, checksum-verified install fragment. */
const TOOLCHAIN_PATH = "container/toolchains/aws-emulator.sh";
/** The pinned, checksum-verified aws-cli fragment (CI must not use the runner's). */
const CLI_TOOLCHAIN_PATH = "container/toolchains/aws-cli.sh";
/** The runner script the workflow must install onto the PATH. */
const RUNNER_PATH = "container/aws-emulator-run.sh";
const DOCKER_SOCK = "/var/run/docker.sock";
const CHECKOUT_PREFIX = "actions/checkout@";
/** The `uses` value of the quality.yml job that calls this workflow. */
export const AWS_EMULATOR_USES = "./.github/workflows/aws-emulator.yml";

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Return the `run` text of a step, or "" when absent. */
function runOf(step: unknown): string {
  return isObject(step) && typeof step.run === "string" ? step.run : "";
}

/** The steps of a job, or [] when absent. */
export function stepsOf(job: Record<string, unknown>): unknown[] {
  return Array.isArray(job.steps) ? job.steps : [];
}

/**
 * Whether a physical `run:` line is a Bash comment line: no backslash
 * continuation is pending into it, and its first character after spaces and
 * tabs (Bash's only blanks, unlike JavaScript's `trim()`) is `#`. A `#` line
 * that a trailing backslash continues into is part of that command (Issue
 * #5304). Callers check it only outside a quoted word: a `#` line inside one
 * is text of that word (Issue #5353).
 */
function isCommentLine(pending: string, physical: string): boolean {
  return pending === "" && physical.replace(/^[ \t]+/, "").startsWith("#");
}

/**
 * Whether a line ends in a backslash continuation: an odd run of trailing
 * backslashes. An even run is escaped backslashes, so the command ends at the
 * newline (`FOO=\\` assigns one backslash and the next line is its own
 * command), as Bash reads it outside quotes.
 */
function endsInContinuation(line: string): boolean {
  let run = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) run++;
  return run % 2 === 1;
}

/**
 * Whether a physical line that a continuation reaches opens a comment: its
 * first character after spaces and tabs is `#`, and that `#` starts a word in
 * the joined line, because blanks sit before it on this line or at the end of
 * the pending text (`set -e \` then `# note`). A comment ends at its physical
 * newline, so a backslash at its end is comment text, not a continuation
 * (ShellCheck SC1143). `sh\` then `#` is the word `sh#`, not a comment.
 */
function continuedIntoComment(pending: string, physical: string): boolean {
  const lead = /^[ \t]*#/.exec(physical);
  if (lead === null) return false;
  return lead[0].length > 1 || /[ \t]$/.test(pending);
}

/** Quoting open at the end of a physical line: none, '…', "…", $'…', or unknown. */
type QuoteState = "" | "'" | '"' | "$'" | "unknown";

/** A physical line as {@link scanLine} reads it. */
interface LineScan {
  /** The quoting open at the end of the line. */
  open: QuoteState;
  /** A `#` that starts a word outside quotes ends the line as a comment. */
  comment: boolean;
}

/**
 * Whether `pending` (unquoted continuation text) ends in a `$` that is neither
 * escaped nor the second half of a `$$`, so it can still open `$'` or pair as
 * `$$` with the first character of the next physical line.
 */
function endsInLoneDollar(pending: string): boolean {
  const run = /(\\*)(\$+)$/.exec(pending);
  if (run === null) return false;
  const escaped = (run[1] ?? "").length % 2 === 1;
  const dollars = (run[2] ?? "").length - (escaped ? 1 : 0);
  return dollars % 2 === 1;
}

/**
 * The quoting open at the end of `physical`, given the `state` at its start,
 * and whether the scan reached a comment. `before` is the text of the same
 * logical line before `physical` (the pending continuation, "" for none), so a
 * `#` at the start of `physical` is checked against the blank or operator
 * before it. A `#` that starts a word outside quotes ends the scan: it is a
 * comment (`comment` is true). Quoting this scanner does not model (a backtick,
 * `$(` or `${` with nested quoting, a here-document) is sticky and returns
 * "unknown" with `comment` false; callers treat any state but "" as open, so
 * unknown fails closed (Issue #5353).
 */
function scanLine(
  state: QuoteState,
  physical: string,
  before: string,
): LineScan {
  if (state === "unknown") return { open: "unknown", comment: false };
  let open: QuoteState = state;
  // Whether a word starts at the next character: nothing, or a blank or
  // operator, precedes it. An escape or quote is a word character.
  let boundary = /(^|[ \t;&|()<>])$/.test(before);
  let i = 0;
  // A lone unquoted `$` that ended the pending continuation still pairs with
  // the start of this line once Bash removes the backslash-newline: with a
  // `'` it opens `$'…'`, and with a `$` it is the `$$` parameter. The same
  // rule as `shellCommands` (CODING-STANDARDS.md "Change every copy of a
  // twinned rule", PR #5610 review).
  if (open === "" && endsInLoneDollar(before)) {
    if (physical[0] === "'") {
      open = "$'";
      boundary = false;
      i = 1;
    } else if (physical[0] === "$") {
      boundary = false;
      i = 1;
    }
  }
  while (i < physical.length) {
    const c = physical[i] ?? "";
    if (open === "'") {
      boundary = false;
      if (c === "'") open = "";
      i += 1;
    } else if (open === '"') {
      boundary = false;
      if (c === "\\") {
        i += 2;
      } else if (c === '"') {
        open = "";
        i += 1;
      } else if (c === "`" || physical.startsWith("$(", i)) {
        return { open: "unknown", comment: false };
      } else if (physical.startsWith("${", i)) {
        const close = physical.indexOf("}", i + 2);
        if (close === -1) return { open: "unknown", comment: false };
        if (/['"`]|\$\(/.test(physical.slice(i + 2, close))) {
          return { open: "unknown", comment: false };
        }
        i = close + 1;
      } else {
        i += 1;
      }
    } else if (open === "$'") {
      boundary = false;
      if (c === "\\") {
        i += 2;
      } else if (c === "'") {
        open = "";
        i += 1;
      } else {
        i += 1;
      }
    } else if (c === "#" && boundary) {
      return { open, comment: true };
    } else if (c === "\\") {
      boundary = false;
      i += 2;
    } else if (c === "$" && physical[i + 1] === "$") {
      // `$$` is the process-ID parameter, read as one unit before any
      // opener: the `'` after it opens an ordinary single-quoted word.
      boundary = false;
      i += 2;
    } else if (c === "$" && physical[i + 1] === "'") {
      open = "$'";
      boundary = false;
      i += 2;
    } else if (c === "'" || c === '"') {
      open = c === "'" ? "'" : '"';
      boundary = false;
      i += 1;
    } else if (c === "`") {
      return { open: "unknown", comment: false };
    } else if (c === "<" && physical[i + 1] === "<") {
      if (physical[i + 2] !== "<") return { open: "unknown", comment: false };
      boundary = true;
      i += 3;
    } else {
      boundary = /[ \t;&|()<>]/.test(c);
      i += 1;
    }
  }
  return { open, comment: false };
}

/**
 * The `run:` text of a step as Bash reads it: backslash-newline removed with
 * no blank inserted (the next line's leading whitespace is kept), and comment
 * lines, per {@link isCommentLine}, dropped. Joining without a blank keeps
 * `sh\` + `#` as the word `sh#`, as Bash does. A line joins the next only on
 * a real continuation, per {@link endsInContinuation}, outside a comment: a
 * line ending in an escaped backslash stays its own command, and so does the
 * line after a `#` comment that a continuation reached (see
 * {@link continuedIntoComment}), whatever the comment ends in. A line that
 * ends in a comment is kept unchanged, trailing backslash included: a comment
 * ends at its physical newline, so `shellCommands` reads that backslash as
 * comment text and ends the command there (Issue #5348).
 *
 * A line is a comment only outside a quoted word: the quoting open at each
 * kept line's end is tracked with {@link scanLine}, so a `#` line inside a
 * quoted word opened on an earlier line is kept as code. Unknown quoting keeps
 * the line too (Issue #5353), and still joins a continuation: a `#` inside a
 * backtick substitution does not hide the line end from Bash, and the joined
 * text keeps every word for the regex readers (`stepMayRetagImage`, the
 * `GITHUB_ENV`/`GITHUB_PATH` check) while the exact allowlists refuse a
 * segment holding the backtick or `<<` (Issue #5348).
 */
function codeOf(step: unknown): string {
  const lines: string[] = [];
  let continued = "";
  let quote: QuoteState = "";
  for (const physical of runOf(step).split("\n")) {
    if (quote === "" && isCommentLine(continued, physical)) continue;
    const line = continued + physical;
    if (
      quote === "" && continued !== "" &&
      continuedIntoComment(continued, physical)
    ) {
      // The `#` comment contributes no code: the command ends before it, and
      // its physical line is dropped.
      lines.push(continued);
      continued = "";
      continue;
    }
    const scan = scanLine(quote, physical, continued);
    quote = scan.open;
    if (endsInContinuation(line) && !scan.comment) {
      continued = line.slice(0, -1);
      continue;
    }
    continued = "";
    lines.push(line);
  }
  if (continued !== "") lines.push(continued);
  return lines.join("\n");
}

/**
 * The command segments of a step's `run:`, or [] when the step's code has any
 * `|`, `;` or `&`: those could swallow an exit status (`|| true`, a pipe, a
 * trailing command or a background job) or skip a command (`if x; then`), so
 * such a step counts as neither running nor installing anything.
 */
function segmentsOf(step: unknown): string[][] {
  const code = codeOf(step);
  if (/[|;&]/.test(code)) return [];
  return shellSegments(code);
}

/**
 * Whether a segment runs `path` in command position: the command word ends
 * with `path`, or is `bash`/`sh` and the next word does. A `!`, or an
 * `if`/`while`/`until` condition, in front of the command does not count: the
 * script's exit status would no longer decide the step (`! ./test.sh` turns a
 * failure into success and is exempt from `set -e`).
 */
function segmentInvokes(words: string[], path: string): boolean {
  const i = statusPreservingCommandIndex(words);
  if (i === -1) return false;
  const head = words[i] ?? "";
  if (head.endsWith(path)) return true;
  return (head === "bash" || head === "sh") &&
    (words[i + 1] ?? "").endsWith(path);
}

/**
 * Whether a segment installs `RUNNER_PATH` by `install` or `cp` with the
 * runner script as a later word. An `echo` naming it does not count.
 */
function segmentInstallsRunner(words: string[]): boolean {
  const i = statusPreservingCommandIndex(words);
  if (i === -1) return false;
  const head = words[i] ?? "";
  return (head === "install" || head === "cp") &&
    words.slice(i + 1).some((w) => w.endsWith(RUNNER_PATH));
}

/** Whether a step runs `path` in command position with its exit status intact. */
function stepInvokes(step: unknown, path: string): boolean {
  return segmentsOf(step).some((w) => segmentInvokes(w, path));
}

/** Whether a step installs the runner script with its exit status intact. */
function stepInstallsRunner(step: unknown): boolean {
  return segmentsOf(step).some(segmentInstallsRunner);
}

/** The strict-mode preamble a step may open with. */
const STRICT_MODE = "set -euo pipefail";

/**
 * The step's one command after an optional leading {@link STRICT_MODE}, or
 * undefined when none or more than one remains. The preamble counts only as
 * the first command: under a shell with no errexit (`bash {0}`) a step's exit
 * status is its last command's, so a `set` after the command would replace a
 * failure with success (Issue #5316).
 */
function soleCommandAfterStrictMode<T>(
  commands: T[],
  text: (command: T) => string,
): T | undefined {
  const first = commands[0];
  const rest = first !== undefined && text(first) === STRICT_MODE
    ? commands.slice(1)
    : commands;
  return rest.length === 1 ? rest[0] : undefined;
}

/** Every exact command line that runs `path` with its status intact: by its exact path, bare or `./`-prefixed, alone or after `bash`/`sh`. */
function exactCommands(path: string): string[] {
  return [path, `./${path}`].flatMap((p) => [p, `bash ${p}`, `sh ${p}`]);
}

/** Every exact command line that runs the test script. */
const TEST_COMMANDS = exactCommands(SCRIPT_PATH);

/**
 * Whether the step's code is only an optional leading `set -euo pipefail` and
 * exactly one segment, the last, that is one of `commands`. The match is
 * exact: a path that merely ends with the script path could be another file,
 * and an inline assignment (`BASH_ENV=x bash ...`) could run code first.
 */
function stepIsOnlyScript(step: unknown, commands: string[]): boolean {
  const words = soleCommandAfterStrictMode(
    segmentsOf(step),
    (w) => w.join(" "),
  );
  return words !== undefined && commands.includes(words.join(" "));
}

const SHELL_OPTION_NAMES = ["pipefail", "errexit", "nounset", "xtrace"];
const SHELL_COMMANDS = ["bash", "sh"].flatMap((name) => [
  name,
  `/bin/${name}`,
  `/usr/bin/${name}`,
]);

/**
 * Whether a `shell:` value runs the `run:` body, by allowlist: `bash` or `sh`,
 * bare or as `/bin/` or `/usr/bin/` (any other path could be a planted
 * look-alike), then zero or more of `--noprofile`, `--norc`, a cluster of
 * `e`/`u`/`x` flags, or `-o`/`-eo` followed by pipefail, errexit, nounset or
 * xtrace; then, if anything follows, exactly `{0}`. Everything else (`-c`,
 * `-s`, `-n`, `-o noexec`, extra words, other commands) is refused.
 */
function shellRunsBody(value: string): boolean {
  const words = value.trim().split(/\s+/);
  if (!SHELL_COMMANDS.includes(words[0] ?? "")) return false;
  let i = 1;
  while (i < words.length) {
    const w = words[i] ?? "";
    if (w === "--noprofile" || w === "--norc" || /^-[eux]+$/.test(w)) {
      i += 1;
    } else if (
      /^-[eux]*o$/.test(w) && SHELL_OPTION_NAMES.includes(words[i + 1] ?? "")
    ) {
      i += 2;
    } else break;
  }
  const rest = words.slice(i);
  return rest.length === 0 || (rest.length === 1 && rest[0] === "{0}");
}

/**
 * Whether a step's effective shell (`step.shell`, else the job's, else the
 * workflow's `defaults.run.shell`) runs the `run:` body: unset, or allowed by
 * `shellRunsBody`. Returns the shell value in `value`, for the finding message.
 */
function effectiveShell(
  workflow: Record<string, unknown>,
  job: Record<string, unknown>,
  step: unknown,
): { runsBody: boolean; value: unknown } {
  const value = (isObject(step) ? step.shell : undefined) ??
    defaultShell(job) ?? defaultShell(workflow);
  if (value === undefined) return { runsBody: true, value };
  if (typeof value !== "string") return { runsBody: false, value };
  return { runsBody: shellRunsBody(value), value };
}

/** The job entries of a parsed workflow as `[name, job]` pairs. */
function jobEntries(
  workflow: Record<string, unknown>,
): [string, Record<string, unknown>][] {
  if (!isObject(workflow.jobs)) return [];
  return Object.entries(workflow.jobs).filter((
    entry,
  ): entry is [string, Record<string, unknown>] => isObject(entry[1]));
}

/**
 * Check a parsed aws-emulator.yml. Returns human-readable findings, each
 * prefixed with its invariant in square brackets; an empty list means the
 * workflow is sound.
 */
export function checkAwsEmulatorWorkflow(workflow: unknown): string[] {
  if (!isObject(workflow)) {
    return ["workflow is not an object"];
  }
  const problems: string[] = [];
  const jobs = jobEntries(workflow);

  // (a) the test step, in the job that runs it.
  const testJob = jobs.find(([, job]) =>
    stepsOf(job).some((s) => stepInvokes(s, SCRIPT_PATH))
  );
  if (!testJob) {
    problems.push(
      `[test-step] no step runs ${SCRIPT_PATH} in command position with its exit status intact`,
    );
  } else {
    const [jobId, job] = testJob;
    const steps = stepsOf(job);
    const testIndex = steps.findIndex((s) => stepInvokes(s, SCRIPT_PATH));
    const testStep = steps[testIndex];
    if (!stepIsOnlyScript(testStep, TEST_COMMANDS)) {
      problems.push(
        `[test-step] the ${SCRIPT_PATH} step must run only an optional leading \`set -euo pipefail\` and then the script by its exact path (bare or ./, alone or after bash or sh), so nothing can skip or replace the deploy or run a look-alike`,
      );
    }
    const softFails = [job, testStep].some((o) =>
      isObject(o) && o["continue-on-error"] !== undefined &&
      o["continue-on-error"] !== false
    );
    if (softFails) {
      problems.push(
        `[test-step] continue-on-error must not be set on job ${jobId} or its ${SCRIPT_PATH} step: a failed deploy must fail the job`,
      );
    }
    if (
      [job, testStep].some((o) => isObject(o) && o.if !== undefined)
    ) {
      problems.push(
        `[test-step] an if: on job ${jobId} or its ${SCRIPT_PATH} step could skip the deploy, and a skipped job reports success`,
      );
    }

    const shell = effectiveShell(workflow, job, testStep);
    if (!shell.runsBody) {
      problems.push(
        `[test-step] the ${SCRIPT_PATH} step's shell (step, job or workflow defaults.run.shell) must be bash or sh that runs the body; got ${
          JSON.stringify(shell.value)
        }`,
      );
    }

    if (
      [testStep, job, workflow].some((o) => isObject(o) && o.env !== undefined)
    ) {
      problems.push(
        `[test-step] the ${SCRIPT_PATH} step, job ${jobId} and the workflow must set no env: a variable such as SHELLOPTS=noexec or BASH_ENV can stop bash running the body or run code first`,
      );
    }
    if (setsWorkingDirectory(workflow, job, testStep)) {
      problems.push(
        `[test-step] the ${SCRIPT_PATH} step may have no working-directory (step, job ${jobId} or workflow defaults.run): it changes which ${SCRIPT_PATH} the relative call runs`,
      );
    }
    if (hasNonPlainCheckout(job)) {
      problems.push(
        `[test-step] every actions/checkout step in job ${jobId} may set with: only persist-credentials and fetch-depth: ref, repository or path change the checked-out tree, so the relative script path could name a look-alike`,
      );
    }

    // (b) the pinned install and the runner install come before the test.
    const toolchainIndex = steps.findIndex((s) =>
      stepInvokes(s, TOOLCHAIN_PATH)
    );
    if (toolchainIndex === -1) {
      problems.push(
        `[pinned-install] no step runs ${TOOLCHAIN_PATH} (the pinned, checksum-verified install) in command position with its exit status intact`,
      );
    } else if (toolchainIndex > testIndex) {
      problems.push(
        `[pinned-install] ${TOOLCHAIN_PATH} must run before the test step`,
      );
    }
    const cliIndex = steps.findIndex((s) => stepInvokes(s, CLI_TOOLCHAIN_PATH));
    if (cliIndex === -1) {
      problems.push(
        `[pinned-cli] no step runs ${CLI_TOOLCHAIN_PATH} (the pinned aws-cli the worker container uses) in command position with its exit status intact`,
      );
    } else if (cliIndex > testIndex) {
      problems.push(
        `[pinned-cli] ${CLI_TOOLCHAIN_PATH} must run before the test step`,
      );
    }
    const runnerIndex = steps.findIndex((s) => stepInstallsRunner(s));
    if (runnerIndex === -1) {
      problems.push(
        `[runner-install] no step installs ${RUNNER_PATH} with its exit status intact`,
      );
    } else if (runnerIndex > testIndex) {
      problems.push(
        `[runner-install] ${RUNNER_PATH} must be installed before the test step`,
      );
    }
  }

  // (c) no service container, no docker socket, no Floci.
  for (const [jobId, job] of jobs) {
    if (job.services !== undefined) {
      problems.push(
        `[no-services] job ${jobId} must not declare services: the emulator runs as a local process`,
      );
    }
  }
  const text = JSON.stringify(workflow);
  if (text.includes(DOCKER_SOCK)) {
    problems.push(
      `[no-docker-socket] no step or volume may mention ${DOCKER_SOCK}`,
    );
  }
  if (/floci/i.test(text)) {
    problems.push("[no-floci] nothing may reference Floci");
  }

  // (d) triggers. YAML 1.1 parsers may read `on` as boolean true.
  const triggers = isObject(workflow.on)
    ? workflow.on
    : isObject(workflow["true"])
    ? workflow["true"]
    : undefined;
  if (!isObject(triggers) || !("workflow_call" in triggers)) {
    problems.push(
      "[triggers] on.workflow_call must be present: quality.yml calls this workflow",
    );
  }
  if (isObject(triggers) && "pull_request" in triggers) {
    problems.push(
      "[triggers] on.pull_request must be absent: a standalone pull_request run is not part of quality.yml's gate",
    );
  }
  if ("concurrency" in workflow) {
    problems.push(
      "[no-concurrency] top-level concurrency must be absent: a called workflow inherits its caller's group and its own would cancel siblings",
    );
  }

  // (e) least-privilege token.
  const permissions = workflow.permissions;
  if (!isObject(permissions) || permissions.contents !== "read") {
    problems.push("[permissions] top-level permissions.contents must be read");
  }

  // (f) every checkout must not persist credentials.
  const checkouts = jobs.flatMap(([, job]) => stepsOf(job)).filter((s) =>
    isObject(s) && typeof s.uses === "string" &&
    s.uses.startsWith(CHECKOUT_PREFIX)
  );
  if (checkouts.length === 0) {
    problems.push("[checkout-credentials] no actions/checkout step found");
  }
  for (const checkout of checkouts) {
    const withBlock = isObject(checkout) && isObject(checkout.with)
      ? checkout.with
      : {};
    if (withBlock["persist-credentials"] !== false) {
      problems.push(
        "[checkout-credentials] actions/checkout step must set with.persist-credentials: false",
      );
    }
  }

  return problems;
}

/**
 * The only `docker run` flags the agent run may carry. Anything else fails
 * closed: `--env` could set `BASH_ENV` for the bash script, and `--mount` or
 * `--volumes-from` could shadow the mounted reference script.
 */
const DOCKER_VALUE_FLAGS = ["--user", "-u", "--volume", "-v", "--entrypoint"];
const DOCKER_BOOLEAN_FLAGS = ["--rm"];
/**
 * Container-job env keys that would reach the agent-run step's shell or
 * docker: `SHELLOPTS=noexec` makes bash exit 0 without running the body.
 */
const INHERITED_ENV_REFUSED = [
  "BASH_ENV",
  "ENV",
  "SHELLOPTS",
  "PATH",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_CONFIG",
];
/** The one volume source: the checkout's CloudFormation directory. */
const AGENT_VOLUME_SOURCE = "${GITHUB_WORKSPACE}/infra/cloudformation";
const AGENT_SCRIPT_NAME = "test-aws-emulator.sh";

/** Strip one surrounding pair of matching quotes. */
function unquote(word: string): string {
  const m = /^(["'])(.*)\1$/.exec(word);
  return m ? (m[2] ?? "") : word;
}

/**
 * Whether `volume` is `AGENT_VOLUME_SOURCE:D:ro` with `entrypoint` exactly
 * `D/test-aws-emulator.sh`, D an absolute path with no `.`, `..` or empty
 * segment. The entrypoint then names the script from the read-only mount.
 */
function volumeHoldsEntrypoint(volume: string, entrypoint: string): boolean {
  const parts = volume.split(":");
  if (parts.length !== 3) return false;
  const [source, dest, mode] = parts as [string, string, string];
  if (source !== AGENT_VOLUME_SOURCE || mode !== "ro") return false;
  const segments = dest.split("/");
  if (
    segments[0] !== "" || segments.length < 2 ||
    segments.slice(1).some((x) => x === "" || x === "." || x === "..")
  ) return false;
  return entrypoint === `${dest}/${AGENT_SCRIPT_NAME}`;
}

/**
 * Whether one segment is exactly the `docker run` of the agent reference
 * command. The arguments are parsed positionally and fail closed: an unknown
 * flag, a different image or any trailing word other than `< /dev/null` means
 * the segment does not count. The last `--user` must be `agent`; there must be
 * exactly one `--volume`, mounting `${GITHUB_WORKSPACE}/infra/cloudformation`
 * read-only at some D; and the last `--entrypoint` must be
 * `D/test-aws-emulator.sh`, so no second mount can shadow the script.
 */
function segmentRunsAwsEmulatorAsAgent(words: string[]): boolean {
  if (words[0] !== "docker" || words[1] !== "run") return false;
  const users: string[] = [];
  const entrypoints: string[] = [];
  const volumes: string[] = [];
  let j = 2;
  while (j < words.length) {
    const w = words[j] ?? "";
    if (!w.startsWith("-")) break;
    if (DOCKER_BOOLEAN_FLAGS.includes(w)) {
      j += 1;
      continue;
    }
    const eq = w.indexOf("=");
    const flag = eq === -1 ? w : w.slice(0, eq);
    if (!DOCKER_VALUE_FLAGS.includes(flag)) return false;
    let value: string;
    if (eq !== -1) {
      value = w.slice(eq + 1);
      j += 1;
    } else {
      if (j + 1 >= words.length) return false;
      value = words[j + 1] ?? "";
      j += 2;
    }
    value = unquote(value);
    if (flag === "--user" || flag === "-u") users.push(value);
    else if (flag === "--entrypoint") entrypoints.push(value);
    else volumes.push(value);
  }
  if (unquote(words[j] ?? "") !== "${IMAGE}") return false;
  const tail = words.slice(j + 1).join(" ");
  if (tail !== "< /dev/null" && tail !== "</dev/null") return false;
  return users[users.length - 1] === "agent" && volumes.length === 1 &&
    volumeHoldsEntrypoint(
      volumes[0] ?? "",
      entrypoints[entrypoints.length - 1] ?? "",
    );
}

/**
 * Whether a step sets its own `IMAGE` (or an `env:` that is not a plain map,
 * such as an expression, which could resolve to one). The agent-run step
 * itself may set no `env:` at all: `BASH_ENV` or `DOCKER_HOST` there would
 * replace the docker command or its daemon.
 */
function stepOverridesImage(step: unknown): boolean {
  if (!isObject(step) || step.env === undefined) return false;
  return !isObject(step.env) || "IMAGE" in step.env;
}

/**
 * Whether a segment is `docker build` tagging `${IMAGE}` (`-t`, `--tag`, or
 * either with `=`).
 */
function segmentBuildsImage(words: string[]): boolean {
  const i = statusPreservingCommandIndex(words);
  if (i === -1 || words[i] !== "docker" || words[i + 1] !== "build") {
    return false;
  }
  return words.slice(i + 2).some((w, k, rest) => {
    if (w === "-t" || w === "--tag") {
      return unquote(rest[k + 1] ?? "") === "${IMAGE}";
    }
    const m = /^(?:-t|--tag)=(.*)$/.exec(w);
    return m !== null && unquote(m[1] ?? "") === "${IMAGE}";
  });
}

/**
 * A step that could change what `${IMAGE}` names between the build and the
 * agent run: it runs a docker/podman command that
 * builds, tags, pulls, loads, imports or commits an image and mentions
 * `IMAGE` or the job's literal tag. A build of some other tag (the job's
 * bad-provider-set probe) does not count. Matched over the step's text, so a
 * mention fails closed.
 */
function stepMayRetagImage(step: unknown, jobTag: string): boolean {
  const text = codeOf(step);
  const retags =
    /\b(?:docker|podman)\s+(?:image\s+)?(?:build|buildx|tag|pull|load|import|commit)\b/
      .test(text);
  return retags &&
    (text.includes("IMAGE") || (jobTag !== "" && text.includes(jobTag)));
}

/**
 * Whether the step's code is only an optional leading `set -euo pipefail` and
 * exactly one segment that is the agent `docker run`, which is the last.
 */
function stepIsAgentRun(step: unknown): boolean {
  const words = soleCommandAfterStrictMode(
    segmentsOf(step),
    (w) => w.join(" "),
  );
  return words !== undefined && segmentRunsAwsEmulatorAsAgent(words);
}

/** The path filter script the `changes` job's `filter` step must run. */
const DETECT_SCRIPT_PATH = ".github/scripts/detect-image-changes.sh";

/** Whether `o` sets `continue-on-error` to anything but `false`. */
function setsSoftContinueOnError(o: Record<string, unknown>): boolean {
  return o["continue-on-error"] !== undefined &&
    o["continue-on-error"] !== false;
}

/** The pull request event values the filter step's env must pass on. */
const FILTER_ENV = {
  BASE_SHA: "${{ github.event.pull_request.base.sha }}",
  HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
};
/** The only env keys the filter step may set. */
const FILTER_ENV_KEYS = ["EVENT_NAME", ...Object.keys(FILTER_ENV)];

/**
 * The filter step's code, one command per line, exactly: an allowlist, not a
 * parse. Non-pull-request events write `image=true` and exit; every other run
 * ends in the detect script, unconditional and in the foreground, so its
 * status ends the step. Any other command (a `||` or `if` guard, a loop, a
 * trailing `&`, an `exit`, an `image=` write, a `GITHUB_OUTPUT` assignment,
 * `export` or `unset`) is refused.
 */
const FILTER_CODE = [
  "set -euo pipefail",
  'if [[ "${EVENT_NAME}" != "pull_request" ]]; then',
  'echo "image=true" >> "$GITHUB_OUTPUT"',
  'echo "${EVENT_NAME} event: image checks run"',
  "exit 0",
  "fi",
  `${DETECT_SCRIPT_PATH} "$BASE_SHA" "$HEAD_SHA"`,
];

/**
 * The step's code lines: comment lines and blank lines dropped, backslash
 * continuations joined as Bash joins them, and runs of ASCII blanks collapsed.
 * A quoted word left open at a line end (a multi-line quoted word, or a
 * trailing backslash inside quotes) is refused, so a `#` line inside it is
 * never read as a comment; the result is then `["invalid open quote"]`
 * (Issue #5353). A `#` comment whose text ends in a backslash is refused the
 * same way, with `["invalid comment continuation"]`, because Bash ends the
 * comment at its newline and the next line is its own command (Issue #5348).
 */
export function codeLines(step: unknown): string[] {
  const code = runOf(step);
  const logical: string[] = [];
  let continued = "";
  for (const physical of code.split("\n")) {
    if (isCommentLine(continued, physical)) {
      // In Bash a comment ends at its physical newline. A trailing backslash
      // is part of the comment, not a continuation (ShellCheck SC1143).
      // Refuse it explicitly so it cannot hide the command on the next line.
      if (physical.endsWith("\\")) return ["invalid comment continuation"];
      continue;
    }
    // Keep executable text closed over the shell syntax we model. Valid Bash
    // comments may contain prose Unicode, but a Unicode space before `#` is
    // executable text rather than a comment and must be refused.
    if (
      [...physical].some((character) => {
        const point = character.codePointAt(0) ?? 0;
        return point !== 0x09 && (point < 0x20 || point > 0x7e);
      })
    ) return ["invalid non-ASCII code"];
    const firstBackslash = physical.indexOf("\\");
    if (firstBackslash !== -1 && firstBackslash !== physical.length - 1) {
      return ["invalid backslash"];
    }
    // A line starts outside quotes (any open quoting returns below), so a
    // quoted word left open here is multi-line and is refused: a `#` line
    // inside it must never be taken for a comment (Issue #5353).
    const scan = scanLine("", physical, continued);
    if (scan.open !== "") return ["invalid open quote"];
    // A trailing comment ends at its physical newline, so its backslash is not
    // a continuation (ShellCheck SC1143). Refuse it, as for a whole-line one.
    if (scan.comment && physical.endsWith("\\")) {
      return ["invalid comment continuation"];
    }
    const line = `${continued}${physical}`;
    if (firstBackslash !== -1 && firstBackslash === physical.length - 1) {
      // Bash removes backslash-newline without inserting a blank. Preserve
      // indentation already present on the following physical line.
      continued = line.slice(0, -1);
      continue;
    }
    continued = "";
    const normalised = line.replace(/^[ \t]+|[ \t]+$/g, "").replace(
      /[ \t]+/g,
      " ",
    );
    if (normalised !== "") logical.push(normalised);
  }
  if (continued !== "") {
    logical.push(continued.replace(/[ \t]+$/g, ""));
  }
  return logical;
}

/** Whether the step's code is exactly {@link FILTER_CODE}. */
function filterCodeIsCanonical(step: unknown): boolean {
  const lines = codeLines(step);
  return lines.length === FILTER_CODE.length &&
    lines.every((l, i) => l === FILTER_CODE[i]);
}

/** The only `with:` inputs a plain checkout may set. */
const CHECKOUT_WITH_KEYS = ["persist-credentials", "fetch-depth"];

/** Whether a checkout's `with:` is absent or sets only {@link CHECKOUT_WITH_KEYS}. */
function checkoutWithIsPlain(withBlock: unknown): boolean {
  return withBlock === undefined ||
    (isObject(withBlock) &&
      Object.keys(withBlock).every((k) => CHECKOUT_WITH_KEYS.includes(k)));
}

/** Whether any `actions/checkout` step in the job has a non-plain `with:`. */
function hasNonPlainCheckout(job: Record<string, unknown>): boolean {
  return stepsOf(job).some((s) =>
    isObject(s) && typeof s.uses === "string" &&
    s.uses.startsWith(CHECKOUT_PREFIX) && !checkoutWithIsPlain(s.with)
  );
}

/**
 * Whether a step only runs `actions/checkout` (pinned or tagged), with no
 * `run:`, `env:` or `shell:` of its own, and a `with:` that is absent or sets
 * only {@link CHECKOUT_WITH_KEYS}. `ref`, `repository`, `path` and the other
 * inputs change the checked-out tree, so the relative script path could name
 * a look-alike; a `with:` that is not an object (an expression) is not plain.
 */
function stepIsPlainCheckout(step: unknown): boolean {
  return isObject(step) && typeof step.uses === "string" &&
    step.uses.startsWith("actions/checkout@") && step.run === undefined &&
    step.env === undefined && step.shell === undefined &&
    checkoutWithIsPlain(step.with);
}

/**
 * Whether a step's working directory may be set: its own `working-directory`,
 * or `defaults.run.working-directory` on its job or the workflow. It changes
 * which file a relative script call names. Fails closed: `defaults` or
 * `defaults.run` that is defined but not an object (an expression) counts as
 * setting one.
 */
function setsWorkingDirectory(
  workflow: Record<string, unknown>,
  job: Record<string, unknown>,
  step: unknown,
): boolean {
  if (isObject(step) && step["working-directory"] !== undefined) return true;
  return [job, workflow].some((record) => {
    const defaults = record.defaults;
    if (defaults === undefined) return false;
    if (!isObject(defaults)) return true;
    const run = defaults.run;
    if (run === undefined) return false;
    return !isObject(run) || run["working-directory"] !== undefined;
  });
}

/**
 * Findings for the `changes` job and the gated job's `needs`: together they
 * decide `IMAGE_CHANGED`, which gates the image steps of job `jobId`.
 */
function imageGateProblems(
  workflow: Record<string, unknown>,
  tag: string,
  jobs: [string, Record<string, unknown>][],
  jobId: string,
  gated: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  const skipNote =
    "so needs.changes.outputs.image is not 'true', every image step and the agent run skip and the required check passes";
  const needs = Array.isArray(gated.needs) ? gated.needs : [gated.needs];
  if (!needs.includes("changes")) {
    problems.push(
      `${tag} job ${jobId} must need changes: without it needs.changes.outputs.image is empty, ${skipNote}`,
    );
  }
  const changes = jobs.find(([id]) => id === "changes")?.[1];
  if (changes === undefined) {
    problems.push(
      `${tag} job changes must exist: it computes IMAGE_CHANGED, and without it ${skipNote}`,
    );
    return problems;
  }
  if (changes.if !== undefined || setsSoftContinueOnError(changes)) {
    problems.push(
      `${tag} job changes must have no if: and no continue-on-error: a skipped or soft-failing job leaves its output empty, ${skipNote}`,
    );
  }
  if (changes.container !== undefined) {
    problems.push(
      `${tag} job changes must set no container: a container can replace the checked-out filter script or change git path handling, ${skipNote}`,
    );
  }
  const outputs = changes.outputs;
  if (
    !isObject(outputs) ||
    outputs.image !== "${{ steps.filter.outputs.image }}"
  ) {
    problems.push(
      `${tag} job changes must set outputs.image to exactly \${{ steps.filter.outputs.image }}: any other value can be a constant, ${skipNote}`,
    );
  }
  const filter = stepsOf(changes).find((s) => isObject(s) && s.id === "filter");
  const others = stepsOf(changes).filter((s) => s !== filter);
  if (!isObject(filter)) {
    problems.push(
      `${tag} job changes must have a step with id: filter: outputs.image reads it, and without it ${skipNote}`,
    );
  } else if (filter.if !== undefined || setsSoftContinueOnError(filter)) {
    problems.push(
      `${tag} the changes filter step must have no if: and no continue-on-error: a skipped or soft-failing step leaves image unset, ${skipNote}`,
    );
  } else if (
    Object.entries(FILTER_ENV).some(([k, v]) =>
      !isObject(filter.env) || filter.env[k] !== v
    )
  ) {
    const wrong = Object.entries(FILTER_ENV).filter(([k, v]) =>
      !isObject(filter.env) || filter.env[k] !== v
    ).map(([k, v]) => `env ${k} to exactly ${v}`);
    problems.push(
      `${tag} the changes filter step must set ${
        wrong.join(" and ")
      }: other values make the path filter diff the wrong commit range`,
    );
  } else if (!effectiveShell(workflow, changes, filter).runsBody) {
    problems.push(
      `${tag} the changes filter step's shell (step, job changes or workflow defaults.run.shell) must be bash or sh that runs the body: otherwise the filter may not run, ${skipNote}`,
    );
  } else if (setsWorkingDirectory(workflow, changes, filter)) {
    problems.push(
      `${tag} the changes filter step may have no working-directory (step, job changes or workflow defaults.run): it changes which ${DETECT_SCRIPT_PATH} the relative call runs, ${skipNote}`,
    );
  } else if (!others.every(stepIsPlainCheckout)) {
    problems.push(
      `${tag} job changes may have no step but the filter step and actions/checkout steps (no run:, no env:, no with: but persist-credentials and fetch-depth, since ref, repository or path change the checked-out tree and the relative script path could name a look-alike): another step could rewrite ${DETECT_SCRIPT_PATH} or write GITHUB_ENV before the filter runs, ${skipNote}`,
    );
  } else if (
    Object.keys(filter.env ?? {}).some((k) => !FILTER_ENV_KEYS.includes(k))
  ) {
    problems.push(
      `${tag} the changes filter step's env must set only ${
        FILTER_ENV_KEYS.join(", ")
      }: another variable such as GITHUB_OUTPUT or BASH_ENV could redirect the image output or run code before the filter, ${skipNote}`,
    );
  } else if (changes.env !== undefined) {
    problems.push(
      `${tag} job changes must set no env: a variable can alter bash, git or the output path before the filter runs, ${skipNote}`,
    );
  } else if (workflow.env !== undefined) {
    problems.push(
      `${tag} workflow must set no env: workflow variables reach the filter and its git script and can change their result or redirect output, ${skipNote}`,
    );
  } else if (runOf(filter).includes("${{")) {
    problems.push(
      `${tag} the changes filter step's raw code must contain no GitHub expression: expressions are expanded before bash, including inside comments, ${skipNote}`,
    );
  } else if (!filterCodeIsCanonical(filter)) {
    problems.push(
      `${tag} the changes filter step's code (comments and blank lines aside) must be exactly: ${
        FILTER_CODE.join(" / ")
      }: any other command can skip the path filter, background it, redirect GITHUB_OUTPUT or write another image value, ${skipNote}`,
    );
  }
  return problems;
}

/** The only `if:` an image-gated step may carry: the job's image gate. */
export const IMAGE_GATE_IF = "env.IMAGE_CHANGED == 'true'";

/** The only `IMAGE_CHANGED` an image-gated job may set. */
export const IMAGE_CHANGED_EXPRESSION = "${{ needs.changes.outputs.image }}";

/**
 * The one owner of the image-gate rules for a job that builds or runs the
 * container image (job `container`, and the arm64 job of Issue #6016): the
 * `changes` job and the job's `needs`; no `if:`, `continue-on-error` or
 * `container:` on the job; `env.IMAGE_CHANGED` exactly
 * {@link IMAGE_CHANGED_EXPRESSION}; `env.IMAGE` a string; no job env that
 * reaches a step's shell or docker ({@link INHERITED_ENV_REFUSED}); and no
 * step that writes `GITHUB_ENV` or `GITHUB_PATH`. `hides` completes "a skipped
 * job hides …" in the findings. Per-step rules are
 * {@link imageGatedStepProblems}.
 */
export function imageGatedJobProblems(
  workflow: Record<string, unknown>,
  tag: string,
  jobId: string,
  job: Record<string, unknown>,
  hides: string,
): string[] {
  const problems = imageGateProblems(
    workflow,
    tag,
    jobEntries(workflow),
    jobId,
    job,
  );
  if (setsSoftContinueOnError(job)) {
    problems.push(
      `${tag} job ${jobId} must not set continue-on-error: a soft-failing job hides ${hides}`,
    );
  }
  if (job.if !== undefined) {
    problems.push(
      `${tag} job ${jobId} must not have an if:: a skipped job hides ${hides}`,
    );
  }
  if (job.container !== undefined) {
    problems.push(
      `${tag} job ${jobId} must set no container: its docker and shell would come from another image`,
    );
  }
  // Workflow env is rejected categorically by imageGateProblems because it
  // also reaches the changes filter. Check only the job here so one unsafe
  // workflow variable produces one actionable finding.
  const inherited = isObject(job.env)
    ? Object.keys(job.env).filter((key) => INHERITED_ENV_REFUSED.includes(key))
    : [];
  if (inherited.length > 0) {
    problems.push(
      `${tag} job ${jobId} env must not set ${
        inherited.join(", ")
      }: each reaches the image steps and could replace their shell start-up, docker or daemon`,
    );
  }
  const steps = stepsOf(job);
  if (steps.some((s) => /GITHUB_(?:ENV|PATH)/.test(codeOf(s)))) {
    problems.push(
      `${tag} no step in job ${jobId} may write GITHUB_ENV or GITHUB_PATH: either could change IMAGE, IMAGE_CHANGED or the docker on the PATH for ${hides}`,
    );
  }
  if (!isObject(job.env) || typeof job.env.IMAGE !== "string") {
    problems.push(
      `${tag} job ${jobId} must set env.IMAGE to the tag its docker build step builds`,
    );
  }
  if (
    !isObject(job.env) || job.env.IMAGE_CHANGED !== IMAGE_CHANGED_EXPRESSION
  ) {
    problems.push(
      `${tag} job ${jobId} must set env.IMAGE_CHANGED to exactly \${{ needs.changes.outputs.image }}: a constant would skip the build and ${hides}`,
    );
  }
  return problems;
}

/**
 * The step-level image-gate rules shared by every step that counts towards
 * building or running the image (the agent-run step, and the arm64 build and
 * verify steps): no `continue-on-error`; an `if:` that is absent or exactly
 * {@link IMAGE_GATE_IF}; no `env:`, since `IMAGE`, `BASH_ENV` or `DOCKER_HOST`
 * there would change what runs; and an effective shell (step, job or workflow
 * `defaults.run.shell`) that runs the body. `label` names the step in the
 * findings. An empty list means the step runs, under bash, whenever the image
 * changed.
 */
export function imageGatedStepProblems(
  workflow: Record<string, unknown>,
  tag: string,
  job: Record<string, unknown>,
  step: unknown,
  label: string,
): string[] {
  if (!isObject(step)) return [`${tag} ${label} is not a mapping`];
  const problems: string[] = [];
  if (setsSoftContinueOnError(step)) {
    problems.push(
      `${tag} ${label} must not set continue-on-error: a failed run must fail the check`,
    );
  }
  if (step.if !== undefined && step.if !== IMAGE_GATE_IF) {
    problems.push(
      `${tag} ${label}'s if: must be absent or exactly ${IMAGE_GATE_IF}, the job's image gate; got ${
        JSON.stringify(step.if)
      }`,
    );
  }
  if (step.env !== undefined) {
    problems.push(
      `${tag} ${label} must not set env: IMAGE, BASH_ENV or DOCKER_HOST there would change what runs`,
    );
  }
  const shell = effectiveShell(workflow, job, step);
  if (!shell.runsBody) {
    problems.push(
      `${tag} ${label}'s shell (step, job or workflow defaults.run.shell) must be bash or sh that runs the body; got ${
        JSON.stringify(shell.value)
      }`,
    );
  }
  return problems;
}

/**
 * Check a parsed container-build.yml: job `container` has a step that runs the
 * AWS Emulator reference command as `agent` in a fresh container, with its
 * exit status intact (`[container-agent-run]`). It also checks that the gate
 * feeding `IMAGE_CHANGED` is intact: `container` needs `changes`; `changes`
 * exists with no `if:` or soft `continue-on-error` and with `outputs.image`
 * set to the filter step's output; and the `filter` step has no `if:` or soft
 * `continue-on-error`, takes its SHAs from the pull request event, sets no
 * other env, has a shell that runs the body, and has exactly the allowlisted
 * code ending in the detect script call. The job allows only checkout and the
 * filter step, no job container and no job env. The checkout's `with:` may
 * set only `persist-credentials` and `fetch-depth`, and no `working-directory`
 * (step, job or workflow `defaults.run`) may reach the filter step. The
 * workflow may set no env,
 * and the raw filter body may contain no GitHub expression. Never throws on
 * malformed input.
 */
export function checkContainerBuildRunsAwsEmulator(
  workflow: unknown,
): string[] {
  const tag = "[container-agent-run]";
  if (!isObject(workflow)) return [`${tag} workflow is not an object`];
  const job = jobEntries(workflow).find(([id]) => id === "container")?.[1];
  const step = job === undefined
    ? undefined
    : stepsOf(job).find(stepIsAgentRun);
  if (job === undefined || step === undefined || !isObject(step)) {
    return [
      `${tag} no step in job container runs the AWS Emulator reference command as agent (docker run --rm --user agent, exactly one read-only infra/cloudformation volume at D, --entrypoint D/test-aws-emulator.sh, image \${IMAGE}) with its exit status intact`,
    ];
  }
  const problems: string[] = imageGatedJobProblems(
    workflow,
    tag,
    "container",
    job,
    "the agent run",
  );
  problems.push(
    ...imageGatedStepProblems(workflow, tag, job, step, "the agent-run step"),
  );
  const steps = stepsOf(job);
  const stepIndex = steps.indexOf(step);
  const jobEnv = job.env;
  const jobTag = isObject(jobEnv) && typeof jobEnv.IMAGE === "string"
    ? jobEnv.IMAGE
    : "";
  const buildIndex = steps.findIndex((s, k) =>
    k < stepIndex && !stepOverridesImage(s) &&
    segmentsOf(s).some(segmentBuildsImage)
  );
  if (buildIndex === -1) {
    problems.push(
      `${tag} no earlier step in job container runs docker build -t "\${IMAGE}" without its own env.IMAGE: the agent run must use the image just built`,
    );
  } else if (
    steps.slice(buildIndex + 1, stepIndex).some((s) =>
      stepMayRetagImage(s, jobTag)
    )
  ) {
    problems.push(
      `${tag} a step between the docker build and the agent run builds, tags, pulls, loads, imports or commits an image, so \${IMAGE} may no longer be the image just built`,
    );
  }
  if (hasNonPlainCheckout(job)) {
    problems.push(
      `${tag} every actions/checkout step in job container may set with: only persist-credentials and fetch-depth: ref, repository or path change the tree built into the image and mounted for the agent run`,
    );
  }
  return problems;
}

/**
 * Check a parsed quality.yml: some job calls the AWS Emulator workflow, the
 * `gate` job needs that job, and `gate` is wired to judge the result: `if:`
 * is `always()`, no soft `continue-on-error` (unset or `false`), and a step
 * runs `.github/scripts/gate.sh` by its exact path as its only command with
 * `NEEDS_JSON` set to `${{ toJSON(needs) }}`, no `if:` or soft
 * `continue-on-error`, and a shell that runs the body; no other step but
 * `actions/checkout` whose `with:` sets only `persist-credentials` and
 * `fetch-depth`. The gate step's env sets only `NEEDS_JSON`; the gate job and
 * the workflow set no `env:`; the gate job sets no `container:`; and no
 * `working-directory` (step, job or workflow `defaults.run`) is set. Never
 * throws on malformed input.
 */
export function checkQualityCallsAwsEmulator(quality: unknown): string[] {
  if (!isObject(quality)) return ["quality workflow is not an object"];
  const problems: string[] = [];
  const jobs = jobEntries(quality);
  const caller = jobs.find(([, job]) => job.uses === AWS_EMULATOR_USES);
  if (!caller) {
    problems.push(
      `[gate-call] no quality.yml job has uses: ${AWS_EMULATOR_USES}`,
    );
    return problems;
  }
  const gate = jobs.find(([id]) => id === "gate")?.[1];
  const needs = gate?.needs;
  const list = Array.isArray(needs)
    ? needs
    : needs === undefined
    ? []
    : [needs];
  if (!list.includes(caller[0])) {
    problems.push(
      `[gate-needs] the gate job must need ${
        caller[0]
      }, so a failed or skipped AWS Emulator run turns gate red`,
    );
  }
  if (gate) problems.push(...gateJudgesNeeds(quality, gate));
  return problems;
}

const GATE_SCRIPT_PATH = ".github/scripts/gate.sh";
const ALWAYS_CONDITIONS = ["always()", "${{ always() }}"];

/** Every exact command line that runs the gate script. */
const GATE_COMMANDS = exactCommands(GATE_SCRIPT_PATH);

/**
 * Whether a step's code is, after an optional leading `set -euo pipefail`,
 * exactly one command: the gate script by its exact path, bare or after
 * `bash`/`sh`. A path that merely ends with the script name could be another
 * file.
 *
 * The lines come from {@link codeLines}, which joins backslash continuations
 * before it treats a `#` line as a comment, as Bash does. `codeLines` and
 * {@link codeOf} share {@link isCommentLine}, so neither drops a `#` line that
 * a continuation reaches (`.github/scripts/gate.sh\` then `# || true` is
 * `.github/scripts/gate.sh# || true`, so the script never runs and the step is
 * always green). Both also share {@link scanLine}, so neither drops a
 * `#` line inside a quoted word (Issue #5353). The gate step uses `codeLines`
 * because it compares exact lines against an allowlist (Issue #5110).
 */
function stepRunsGateScript(step: unknown): boolean {
  const line = soleCommandAfterStrictMode(codeLines(step), (l) => l);
  return line !== undefined && GATE_COMMANDS.includes(line);
}

/**
 * The findings for the rest of the chain that turns a skipped, cancelled or
 * failed needed job into a red `gate`: the job runs always, is not soft, and
 * has a step that runs the gate script on `toJSON(needs)`. Env, `container:`
 * and `working-directory` settings that could replace the script, stop bash
 * running it or run code first are findings of their own.
 */
function gateJudgesNeeds(
  quality: Record<string, unknown>,
  gate: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  const condition = gate.if;
  if (
    typeof condition !== "string" ||
    !ALWAYS_CONDITIONS.includes(condition.trim())
  ) {
    problems.push(
      `[gate-always] the gate job must have if: always(), so a skipped aws-emulator run is judged by gate.sh instead of skipping gate, which GitHub reports as passing; got ${
        JSON.stringify(condition)
      }`,
    );
  }
  if (setsSoftContinueOnError(gate)) {
    problems.push(
      "[gate-soft] continue-on-error must not be set on the gate job: a failed gate would still report success",
    );
  }
  const gateSteps = stepsOf(gate);
  const step = gateSteps.find(stepRunsGateScript);
  if (!isObject(step)) {
    problems.push(
      `[gate-script] no gate step runs ${GATE_SCRIPT_PATH} as its only command with its exit status intact`,
    );
    return problems;
  }
  if (!gateSteps.every((s) => s === step || stepIsPlainCheckout(s))) {
    problems.push(
      `[gate-script] the gate job may have no step but actions/checkout (with: only persist-credentials and fetch-depth) and the gate script step, since another step could replace or skip the script, or check out another tree`,
    );
  }
  const env = step.env;
  const needsJson = isObject(env) ? env.NEEDS_JSON : undefined;
  if (
    typeof needsJson !== "string" ||
    needsJson.trim() !== "${{ toJSON(needs) }}"
  ) {
    problems.push(
      `[gate-script] the gate script step must set env.NEEDS_JSON to exactly \${{ toJSON(needs) }}, so the script judges the real results; got ${
        JSON.stringify(needsJson)
      }`,
    );
  }
  if (step.if !== undefined || setsSoftContinueOnError(step)) {
    problems.push(
      `[gate-script] the gate script step must have no if: and no continue-on-error, since a skipped or soft step judges nothing`,
    );
  }
  const shell = effectiveShell(quality, gate, step);
  if (!shell.runsBody) {
    problems.push(
      `[gate-script] the gate script step's shell must be bash or sh that runs the body; got ${
        JSON.stringify(shell.value)
      }`,
    );
  }
  const envReason =
    "another variable such as SHELLOPTS=noexec or BASH_ENV can stop bash running the body or run code first";
  if (
    env !== undefined &&
    (!isObject(env) || Object.keys(env).some((k) => k !== "NEEDS_JSON"))
  ) {
    problems.push(
      `[gate-script] the gate script step's env must set only NEEDS_JSON: ${envReason}`,
    );
  }
  if (gate.env !== undefined) {
    problems.push(
      `[gate-script] the gate job must set no env: ${envReason}`,
    );
  }
  if (quality.env !== undefined) {
    problems.push(
      `[gate-script] quality.yml must set no workflow env: ${envReason}`,
    );
  }
  if (gate.container !== undefined) {
    problems.push(
      "[gate-script] the gate job must set no container: a container can replace the checked-out gate script or its shell",
    );
  }
  if (setsWorkingDirectory(quality, gate, step)) {
    problems.push(
      `[gate-script] the gate script step may have no working-directory (step, job gate or workflow defaults.run): it changes which ${GATE_SCRIPT_PATH} the relative call runs`,
    );
  }
  return problems;
}
