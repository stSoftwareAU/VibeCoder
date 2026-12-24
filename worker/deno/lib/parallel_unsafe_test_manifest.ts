/**
 * Test files that cannot run under `deno test --parallel` (Issue #940).
 *
 * The gate's `deno test` stage ran sequentially and took 42+ minutes on a
 * 10-core host against a 45-minute phase budget, so issues died in
 * `quality_gate` having changed nothing wrong (#805 twice, #808).
 * `--parallel` takes the same suite to 2m23s — an 18x win that could not be
 * taken, because parallel workers share one process environment and a test
 * that mutates it races whatever else is running:
 *
 * ```ts
 * // container_entrypoint_test.ts
 * Deno.env.set("VIBE_SCRATCH_DIR", hostScratch);
 * ```
 *
 * (The example has now moved twice. It was `commit_and_push_pending_test.ts`
 * setting `VIBE_RUN_ID` until #963 gave the run id an explicit parameter, then
 * `prompt_manager_test.ts` setting `VIBE_BASE_DIR` until #968 gave
 * `getPromptsDir` an injected environment lookup — which is the whole point of
 * the list going down.)
 *
 * Measured with `DENO_JOBS=4`: 48 failures, ~16 of them genuine races. The
 * remainder were attributed to "the pre-existing pwsh failures". #971
 * re-measured that half on a host with PowerShell installed and found 18
 * test-side defects rather than 32 standing failures — a resolver bug in
 * `setup_ps1_test.ts` and two tests timing themselves — all fixed in #988.
 *
 * Issue #880 capped that debt so it could not grow. This module takes most of
 * the prize without waiting for the debt to be paid: the list moves out of the
 * test file and into a manifest the gate can read, so the unit suite runs in
 * two passes — everything not listed here under `--parallel`, then these files
 * serially, where mutating the process environment is safe again.
 *
 * Two corrections to #880's baseline had to come first, because a split that
 * rests on a wrong list is a gate that goes red on somebody else's change.
 *
 * The first: #880 grepped each suite's own source and stopped there.
 * `tests/support/repo_prompts.ts` deletes the prompt-directory variables and
 * calls `Deno.chdir(REPO_ROOT)` **at module scope**, so importing it is the
 * mutation; 35 suites import it and 33 of those contain no mutation of their
 * own. `tests/support/env.ts` is the second such helper. Following imports
 * across the `tests/` tree, and matching `Deno.env.delete` as well, takes the
 * list from 92 files to 135 — 43 suites that were already unsafe and would
 * have gone straight into the parallel pass. 39 of the 43 are hidden behind a
 * helper; the other 4 delete a variable rather than setting one.
 *
 * There turned out to be a second reason a file cannot share a machine, and
 * the first `--parallel` trial found it: six failures were ReDoS guards whose
 * budgets are wall-clock, beaten by their own workers rather than by any
 * change. {@link WALL_CLOCK_TEST_FILES} carries those. A third, narrower
 * reason showed up in the trial after: two suites that spawn something real —
 * a container runtime, `run.sh` — and then race it, which nine competing
 * workers win. {@link SUBPROCESS_TIMING_TEST_FILES} carries these suites, with
 * the measurement that put them there.
 *
 * {@link PARALLEL_UNSAFE_TEST_FILES} is the union the gate actually ignores.
 *
 * Neither list is its own classification — {@link mutatesProcessState} and
 * {@link measuresWallClock} are. `parallel_safety_cap_test.ts` and
 * `parallel_unsafe_test_manifest_test.ts` fail when a list and its classifier
 * disagree in either direction, so a new mutator cannot quietly join the
 * parallel pass and a file that was cleaned up cannot linger in the serial one
 * (the trap a stale `HOME_WORKDIR_ALLOWLIST` entry sprang on #805 and again on
 * #808).
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

/**
 * Test files that mutate process-wide state (`Deno.env.set`, `Deno.chdir`).
 *
 * Paths are relative to `worker/deno`, the directory the gate runs
 * `deno test` from — the same convention as `INTEGRATION_TEST_FILES`.
 *
 * This list may **shrink, never grow** — with one exception, which is what
 * took it from 92 entries to 135 at the time it was written: correcting
 * the classifier. #880 grepped
 * each suite's own text, so a helper's mutation was invisible to every suite
 * that imported it. Forty-three files were already unsafe and were named
 * then; the list has since been emptied (below).
 * A new *test* still may not join them.
 *
 * To remove a file, take the value as a
 * parameter or an injected seam instead of mutating the process — most of the
 * code under test already accepts an `env` function for exactly this reason
 * (see `HostDiskMonitor`, `resolveDiskFloors`, `findIssuesByLabel`). Each file
 * removed is one more file that runs in the fast pass.
 *
 * **It is now empty, and #944/#969 are done for this category.** The last
 * seven entries were all CI-log suites, and Issue #986 cleared them in one
 * step rather than by migration: four were the tests of an integration that
 * left the repository, and the other three read a vendor's credentials out
 * of the process environment only because they drove that vendor's client.
 * Driving the provider registry with a fake provider needs no credentials at
 * all, so the mutation had nothing left to do.
 *
 * An empty list is not an invitation. The classifier below still runs over
 * every suite, so a new mutator fails `parallel_safety_cap_test.ts` naming
 * itself, and re-adding an entry here to silence it is the thing this list
 * exists to prevent.
 */
export const PROCESS_STATE_MUTATOR_TEST_FILES: readonly string[] = [];

/**
 * Test files that assert on a real elapsed wall-clock reading (Issue #940).
 *
 * The first `--parallel` trial of the split suite came back with eight
 * failures, and six of them were these:
 *
 * ```text
 * 500k alphanumeric run took 4936ms (budget 3000ms)
 * oversized input took 3022 ms (budget 2000 ms)
 * PEM-body near-miss run took 4656 ms (budget 2000 ms)
 * 256 KiB blob took 2557 ms (budget 2000 ms)
 * alphanumeric run: 16384 chars took 48 ms but 65536 chars (4.0x) took
 *   640 ms, over the 381 ms a linear rule allows
 * ```
 *
 * None is a race and none is a bug in the code under test. They are ReDoS
 * guards, and a ReDoS guard measures how long real work takes. Ten workers on
 * a ten-core host means the work takes longer, so the budget blows — and the
 * ratio assertions are no safer, because the two readings
 * `assertLinearGrowth` compares are taken at different contention levels.
 *
 * Intermittent red on unrelated work is the worst outcome a gate can have: it
 * teaches everyone to re-run rather than read the result. So these join the
 * serial pass, where the machine is theirs and the measurement means what it
 * says.
 *
 * Two entries left, and neither of them is a `claude_runner_*` suite any
 * more. The twenty-five that were took a clock instead (`lib/clock.ts`):
 * `RunClaudeOptions.clock` is what the runner reads time and arms its
 * watchdogs through, so a test drives the deadline rather than sleeping
 * through it. That was 108 s of the serial pass spent asleep against real
 * one- to four-second windows, and — the reason it had to go rather than
 * merely being slow — a watchdog woken late by a busy host reads exactly
 * like a watchdog that did not fire, which is how `claude_runner_kill_bound`
 * and `claude_runner_progress_extension_4296` produced four of PR #1170's
 * own failures. What is left genuinely measures: `growth_bound_test.ts` is
 * the ratio helper's own suite, whose last case has to time real quadratic
 * work on a real clock or it is testing nothing, and
 * `run_ps1_launcher_test.ts` times a launcher watchdog against a container
 * it spawns for real.
 *
 * The serial pass is not a cure, only a smaller dose, and PR #1170 is where
 * that ran out. Twelve ReDoS and scan-bound suites sat here and still went red
 * on `main`: an absolute millisecond budget reports a host 8% slower as a
 * correctness error, and the ratio assertion that replaced it read 30 ms
 * against 355 ms on a loaded laptop for work that is perfectly linear. A fleet
 * of unlike machines under unlike loads has no budget and no ratio that means
 * the same thing twice. All twelve now assert on what the code **produces**
 * for the same adversarial input — a super-linear pattern at those sizes never
 * returns, so the runner's own timeout is the detector — and they left this
 * list for the parallel pass. What remains here genuinely races a real clock:
 * the growth helper's own tests, a launcher watchdog timed against a real
 * container, and `plan_coverage_gate_bounds_1245_test.ts`, whose pattern
 * costs about twelve seconds on the largest input GitHub will accept — slow
 * enough to stall a planning close, but not slow enough to hang a test, so
 * the behavioural form has nothing to detect and the ratio is the only signal
 * (Issue #1245).
 *
 * The asymmetry here runs the opposite way to the integration manifest, and
 * that is why {@link measuresWallClock} can afford to be broad. A file wrongly
 * listed still runs, a second or two later than it might have. A file wrongly
 * left out goes red one run in five, on somebody else's change.
 */
export const WALL_CLOCK_TEST_FILES: readonly string[] = [
  // Its growth checks count steps, not time (Issue #6136); it is listed because
  // the classifier matches any import of support/growth.ts.
  "tests/dummy_test_scan_5016_test.ts",
  // The dummy-test scan's helper and nested-registration shapes are guarded
  // by growth measurements through assertLinearGrowth (Issue #5236).
  "tests/dummy_test_scan_growth_5236_test.ts",
  // The admin-only hand-off strips code fences and inline code spans from an
  // untrusted issue body before matching; only a growth measurement separates
  // that linear strip from a backtracking one on hostile backtick runs
  // (Issue #3295).
  "tests/admin_only_finding_test.ts",
  // The issue-routing classifier matches worker, product and marker patterns
  // against an untrusted issue body; only a growth measurement separates
  // those linear patterns from a backtracking one on hostile runs (#3741).
  "tests/issue_routing_classifier_test.ts",
  // The title normaliser runs a pattern over an untrusted draft title; only a
  // growth measurement separates it from a backtracking one (#3742).
  "tests/issue_routing_github_test.ts",
  // The closure-block render scans an agent-authored summary line by line for
  // the two review headings; only a growth measurement separates that scan
  // from the ambiguous `\s*:?\s*$` tail it deliberately does not copy (#2242).
  "tests/closure_verdict_test.ts",
  // The met-closure criterion extraction strips trailing separators from an
  // agent-written PR-summary entry with a backwards scan; only a growth
  // measurement (assertLinearGrowth) separates that linear strip from a
  // backtracking trailing-run regex (Issue #3766).
  "tests/closure_met_check_3766_test.ts",
  // The described-code-change path scan returns the right answer on a long
  // hostile line, only quadratically slowly — so only growth can pin it (#2826).
  "tests/described_code_change_test.ts",
  // The paired run-result scan reads a PR-summary line an agent writes; only
  // a growth measurement separates its linear separator scan from a
  // backtracking regex (Issue #3381).
  "tests/test_plan_recount_red_on_base_3381_test.ts",
  // The Test Plan recount reads agent-written prose for partial additions and
  // "now has N" totals; only a growth measurement separates its linear
  // scans from a quadratic one on a long hostile line (Issue #3740).
  "tests/test_plan_recount_partial_3740_test.ts",
  // The "Added N tests to `file`" partial-addition pattern reads agent-written
  // Test Plan prose; only a growth measurement separates its linear scan from
  // a backtracking one on a long hostile line (Issue #3983).
  "tests/test_plan_recount_added_n_to_3983_test.ts",
  // The change-request quote extractor scans reviewer-written text; only a
  // growth measurement separates its linear hand-written scanners from a
  // backtracking regex (#3244).
  "tests/change_request_quotes_3244_test.ts",
  // The cross-file anchor link scanner reads every docs Markdown line; only a
  // growth measurement separates its linear inline-link and code-span
  // patterns from the quadratic link regex it replaced (Issue #3337).
  "tests/cross_file_anchors_test.ts",
  // The grill-me stem strip walks a run of trailing punctuation an untrusted
  // commenter chooses the length of; only a growth measurement separates the
  // linear walk from the quadratic regex it replaced (#2183).
  "tests/grill_me_stall_guard_bounds_2183_test.ts",
  // The failure-category catch-all scans an untrusted run failure message (it
  // can quote agent-written PR-summary text); only a growth measurement
  // separates the linear `Error:(?!:)` test from a backtracking one
  // (Issue #3431).
  "tests/failure_diagnosis_bounds_3431_test.ts",
  // The transcript tee checks every string of a model-written stream-json
  // line against the raw redaction; only a growth measurement separates the
  // single forward cursor from a rescan per string (Issue #3826).
  "tests/agent_transcript_growth_3826_test.ts",
  "tests/growth_bound_test.ts",
  "tests/plan_coverage_gate_bounds_1245_test.ts",
  // The pre-commit safety gate's dotenv/config/secrets patterns scan a staged
  // path an untrusted commit can shape; only a growth measurement separates
  // the fixed, linear patterns from the quadratic ones they replaced
  // (Issue #3311).
  "tests/pre_commit_safety_test.ts",
  // The prompt-leak matcher scans one unbroken block per phrase, and only a
  // growth measurement can tell a linear scan from a quadratic one (#1463).
  // The PR-body tier-marker finder scans an untrusted PR body for an
  // unterminated marker prefix; only a growth measurement separates its linear
  // scan from a backtracking one (Issue #3403).
  "tests/pr_body_test.ts",
  "tests/prompt_leak_redaction_test.ts",
  // The result-placeholder gate's suffix and result-line regexes scan an
  // agent-written PR summary or reply, steered by an untrusted issue body;
  // only a growth measurement separates their linear scans from a quadratic
  // one (Issue #3248).
  "tests/result_placeholder_gate_test.ts",
  "tests/run_ps1_launcher_test.ts",
  // The not-planned-refs issue/hunk scanners read an untrusted PR body and
  // diff hunk; only a growth measurement separates their linear scans from
  // the quadratic patterns they replaced (Issue #3223).
  "tests/milestone_not_planned_refs_test.ts",
  // The rustc toolchain-gap detector reads agent-controlled cargo output
  // line by line; only a growth measurement separates its capped, anchored
  // scans from a backtracking pattern (Issue #3255).
  "tests/milestone_merge_gate_test.ts",
  // The per-repo sub-issue ref parser merges pages built from a hostile
  // `repository_url`; only a growth measurement separates its linear scan
  // from a backtracking one (Issue #3319).
  "tests/native_sub_issue_refs_test.ts",
  // The shared Markdown code-span splitter pairs backtick runs in untrusted
  // issue bodies and PR summaries; only a growth measurement separates its
  // linear pairing from the quadratic forward scan it replaced (Issue
  // #3313).
  "tests/markdown_code_spans_test.ts",
  // The release path's line-anchored clone-corrupt-repeat regex scans setup
  // failure messages that quote git output; only a growth measurement
  // separates it from a backtracking one (Issue #3446).
  "tests/clone_corrupt_repeat_growth_3446_test.ts",
  // The shared Markdown logical-unit splitter groups the lines of untrusted
  // PR summaries; only a growth measurement separates its single linear pass
  // from a rescan per line (Issue #3356).
  "tests/markdown_logical_units_3356_test.ts",
  // The flowchart mixed-label scan walks agent-written Markdown a character
  // at a time; only a growth measurement separates that linear scan from a
  // backtracking one on hostile opener runs (Issue #3769).
  "tests/mermaid_validator_growth_3769_test.ts",
  // The security-fix gate's cited-test parsing scans diff lines an agent
  // (steered by an untrusted issue body) writes; only a growth measurement
  // separates its linear declaration scan from a backtracking one on an
  // unclosed quote run (Issue #3659).
  "tests/security_fix_gate_growth_test.ts",
  // The caller checks' definition and diff-header regexes run over untrusted
  // source lines and diffs; only a growth measurement separates their linear
  // patterns from a backtracking one (Issue #3779).
  "tests/caller_checks_3779_test.ts",
  // The egress allowlist validator matches host patterns against untrusted
  // config entries; only a growth measurement separates those linear
  // patterns from a backtracking one on hostile runs (#4045).
  "tests/egress_allowlist_test.ts",
  // A grandchild that holds the output pipes must not hold the call past its
  // timeout; only the elapsed time against the timeout shows the pipes were
  // cancelled rather than drained (Issue #4247).
  "tests/subprocess_timeout_test.ts",
  // Real SIGTERM-ignoring children exercise bounded kill completion at the
  // chokepoints; keep their elapsed assertions out of the parallel pass.
  "tests/subprocess_deadline_4247_test.ts",
  // The prose-scope lexer scans source a pull request changes. Only a growth
  // measurement separates its character loop from a super-linear one on a
  // long line of open brackets and quotes (Issue #4234).
  "tests/doc_prose_scope_lexer_test.ts",
];

/**
 * Whether `source` asserts on a real elapsed wall-clock reading.
 *
 * Two shapes count. Reading a real clock (`performance.now()`, `Date.now()`)
 * and comparing the elapsed value to a bound is the obvious one. Using the
 * repository's own `assertLinearGrowth` helper is the other, and it has to be
 * matched separately because the helper does the timing — the test file that
 * calls it never touches a clock itself, which is exactly how
 * `secret_redaction_bounds_test.ts` was missed on the first pass.
 *
 * A domain "budget" — tokens, spend, a phase deadline against an injected
 * clock — is not matched, and should not be: those are the tests that took
 * the seam instead of the stopwatch.
 */
export function measuresWallClock(source: string): boolean {
  const code = stripComments(source);
  if (GROWTH_HELPER.test(code)) return true;
  if (drivesRealDeadline(code)) return true;
  return REAL_CLOCK.test(code) && ELAPSED_BOUND.test(code);
}

/**
 * Whether any `runClaudeWith*` call in `code` sets a deadline and leaves it
 * on the real clock.
 *
 * Per call site, not per file. The first spelling asked only whether the
 * file mentioned a run *somewhere* and a deadline argument *somewhere*,
 * which was the right question while the only clock was the real one. Now
 * that `RunClaudeOptions.clock` exists, "a run with `timeoutSeconds`" and "a
 * run that will actually sleep for a second" are different facts, and only
 * the second belongs in the serial pass — so the arguments of each call are
 * read together with the call.
 *
 * A call whose options arrive through a spread cannot be read at its own
 * site, so it falls back to the file-wide question the first spelling asked:
 * a deadline named anywhere and no clock named anywhere is a real deadline.
 * The asymmetry runs the safe way — a file wrongly listed runs a second
 * later than it might, a file wrongly cleared goes red one run in five on
 * somebody else's change.
 */
function drivesRealDeadline(code: string): boolean {
  for (const match of code.matchAll(REAL_DEADLINE_RUN)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const args = balancedArgumentText(code, open);
    if (args === undefined) continue;
    const scope = SPREAD_ARG.test(args) ? code : args;
    if (!REAL_DEADLINE_ARG.test(scope)) continue;
    if (INJECTED_CLOCK_ARG.test(scope)) continue;
    return true;
  }
  return false;
}

/**
 * The text between the parenthesis at `openIndex` and its match.
 *
 * Nested brackets are balanced and string literals skipped, so a `)` inside
 * a prompt or a regex cannot end the argument list early. `undefined` when
 * the parenthesis never closes, which only a truncated source can produce.
 */
function balancedArgumentText(
  code: string,
  openIndex: number,
): string | undefined {
  let depth = 0;
  let quote: string | undefined;
  for (let i = openIndex; i < code.length; i++) {
    const char = code[i]!;
    if (quote !== undefined) {
      if (char === "\\") i++;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(" || char === "[" || char === "{") depth++;
    else if (char === ")" || char === "]" || char === "}") {
      depth--;
      if (depth === 0) return code.slice(openIndex + 1, i);
    }
  }
  return undefined;
}

/**
 * Driving the real runner, which is the other way to depend on the clock.
 *
 * `runClaudeWithTimeout` spawns a stub and enforces `timeoutSeconds` and
 * `killAfterSeconds` against the wall clock, so the suite is asserting what
 * happens inside a real one- to four-second window. Nothing in it reads a
 * clock itself, so neither of the other two shapes sees it.
 *
 * Issue #959 is why this is here. It drained eleven `claude_runner_*` suites
 * off `Deno.env`, which is exactly the right fix and moved them out of the
 * mutator list — straight into the parallel pass, where a one-second budget
 * shared with nine workers is not a test but a coin toss. Both halves of the
 * signal are required: naming `timeoutSeconds` in a config object a test
 * merely inspects is not running against it.
 */
const REAL_DEADLINE_RUN = /runClaudeWith(?:Timeout|Retry)\(/g;

/** The deadline arguments that make such a run wall-clock bound. */
const REAL_DEADLINE_ARG = /\b(timeoutSeconds|killAfterSeconds)\s*:/;

/**
 * The seam that takes the deadline off the wall clock.
 *
 * `RunClaudeOptions.clock` (`lib/clock.ts`) is what the runner reads time
 * and arms its timers through, so a run that names one expires when the test
 * advances it and never a moment before. The suite then measures nothing,
 * sleeps for nothing, and belongs in the parallel pass with everything else.
 */
const INJECTED_CLOCK_ARG = /\bclock\s*[:,}]/;

/**
 * Options handed in through a spread, which the call site cannot resolve.
 *
 * `claude_runner_oom_terminal_test.ts` builds one `baseOptions` carrying the
 * deadline and spreads it into four runs; reading only each call's own text
 * would clear all four. Such a call is judged on the whole file instead.
 */
const SPREAD_ARG = /\.\.\./;

/**
 * The shared ratio helper, which does its callers' timing for them.
 *
 * Matched on the **import or the call**, never on the name alone. Issue #943
 * added a suite that reads `support/growth.ts` with `Deno.readTextFile` to
 * assert the audit prompt and the helper agree; matching the bare path
 * claimed it, and a test that never starts a clock does not need the serial
 * pass. Same asymmetry as the integration classifier: match the use, not the
 * mention.
 */
const GROWTH_HELPER =
  /from\s+"[^"\n]*support\/growth\.ts"|assertLinearGrowth\(/;

/** A reading of the real clock. */
const REAL_CLOCK = /performance\.now\(\)|Date\.now\(\)/;

/**
 * An elapsed value compared against a bound.
 *
 * The bound is any number, not only a millisecond-scale one. Issue #959
 * drained the `claude_runner_*` suites off `Deno.env`, which moved them out
 * of the mutator list and would have put them in the parallel pass — and they
 * assert `elapsedSeconds < 4` on a real `Date.now()` delta. A three-digit
 * minimum read that as "not a budget"; four seconds of slack shared with nine
 * other workers is the tightest budget in the tree.
 */
const ELAPSED_BOUND =
  /(took|elapsed|duration|spent|ms)\w*\s*<\s*[0-9_]+|<\s*[A-Z_]*BUDGET/;

/**
 * Test files that race a real subprocess against the clock (Issue #940).
 *
 * The other two categories are classifier-backed, because the signal is in
 * the source. These suites were found by running the split and reading what
 * broke, and no honest regex claims them: what makes them unsafe is that they
 * spawn something real and then depend on it being scheduled promptly.
 *
 * They failed under `--parallel` and passed in the same sequential run, so
 * the entry carries the measurement rather than a hunch. A reason is required
 * for the same purpose it is in `SCRIPT_READING_UNIT_TESTS`: an exemption
 * nobody had to justify is an exemption nobody can retire.
 */
export const SUBPROCESS_TIMING_TEST_FILES: ReadonlyMap<string, string> =
  new Map([
    [
      "tests/fleet_babysitter_chromium_check_4738_test.ts",
      "Issue #5728: two tests start the real babysitter CLI (`deno run` of " +
      "the supervisor, which starts a second `deno run`, and of the watch " +
      "loop), so their cost is Deno loading the worker graph from the " +
      "checkout. From a host-mounted checkout, as the babysitter repair " +
      "clone is, they took about 4s each beside one other suite, 8s and 6s " +
      "in the full --parallel pass, and hit their 30s limit in five of five " +
      "passes when five passes shared the mount; from a VM-local checkout " +
      "they take under 1s. Keep every assertion in the serial pass.",
    ],
    [
      "tests/claude_runner_guest_memory_floor_grace_5634_test.ts",
      "Issue #5634: spawns a real agent stub subprocess and makes short " +
      "real waits around a fake-clock 1 s guest-memory poll; under " +
      "parallel load it crossed " +
      "the unit budget (1.35s) in the pre-push gate beside parallel workers.",
    ],
    [
      "tests/execute_phase_guest_memory_floor_4815_test.ts",
      "Issue #4815: spawns a real git fixture and agent stub subprocess " +
      "and makes short real waits around a fake-clock 1 s guest-memory " +
      "poll to reach the floor stop; under parallel load it " +
      "crossed the unit budget (1.02s) in the pre-push gate beside parallel workers.",
    ],
    [
      "tests/milestone_sync_agent_judgement_test.ts",
      "Issue #2306: drives one whole milestone sync over real git, more " +
      "than 50 git processes and most of them production's own; it crossed " +
      "the unit budget (1.04s) in the pre-push gate beside parallel " +
      "workers. Keep every assertion in the serial pass.",
    ],
    [
      "tests/milestone_sync_already_synced_test.ts",
      "Issue #2030: drives one whole milestone sync over real git while a " +
      "second clone lands the same sync, more than 50 git processes and " +
      "most of them production's own; it crossed the unit budget (1.12s) " +
      "in the pre-push gate beside parallel workers. Keep every assertion " +
      "in the serial pass.",
    ],
    [
      "tests/standalone_turn_limit_3701_test.ts",
      "Issue #3701: spawns a real `deno` subprocess per test to run the " +
      "standalone entry point, so its cost is Deno start-up (4 tests, " +
      "5.35s beside parallel workers in the pre-push gate).",
    ],
    [
      "tests/agent_run_credential_5879_test.ts",
      "Issue #5879: its `settle()` helper (tests/support/agent_run_credential_fixtures.ts) " +
      "allows a fixed 2,000 event-loop yields while the credential's real file writes " +
      "and RSA JWT signing take wall time, so under the parallel pass `one uninterrupted " +
      "credential rotates the token pair across two expirations, same repository and role` " +
      "ran out of yields beside parallel workers (`condition never reached: both files and memory hold ghs_test_5 " +
      "and ghs_test_6`) in ./quality.sh on 15 December 2026, while it passes alone. Keep " +
      "every assertion in the serial pass.",
    ],
    [
      "tests/agent_run_credential_transport_5879_test.ts",
      "Issue #5879: a long-running bash agent drives real git over a child " +
      "`git http-backend` server and the gh shim across token rotations; each " +
      "step waits on that subprocess round trip with a bounded event-loop " +
      "settle. `deno task test:unit` measured the three cases at 2.79s, " +
      "1.74s and 1.68s, so they are slow on purpose and must not contend " +
      "with parallel workers. Keep every assertion in the serial pass.",
    ],
    [
      "tests/capability_security_eval_container_test.ts",
      "spawns a real fake container runtime and races it against a 250ms " +
      "execution timeout; the pre-push gate's --parallel pass failed " +
      "`execution timeouts and output limits preserve proof …` (Issue #5691 " +
      "run), and four isolated re-runs passed in about 800ms",
    ],
    [
      "tests/base_refresh_production_paths_4943_test.ts",
      "Two real Deno updater hosts compete through one stateful GitHub boundary (#4943). " +
      "Independent process state is the contract under test; keep process admission away " +
      "from parallel worker contention around the bounded rendezvous and owned-child timeout. " +
      "The isolated eight-case suite takes approximately 200ms.",
    ],
    [
      "tests/run_core_signal_cleanup_test.ts",
      "Real SIGINT/SIGTERM entrypoint and descendant cleanup. Full --parallel pass: both tests exceeded 1s (2.38s total); isolated: 887ms and 820ms. Process startup and graceful termination contend with parallel workers. Keep every assertion in the required serial pass.",
    ],
    [
      "tests/container_containment_test.ts",
      "builds a real container and bounds `<runtime> volume create` with " +
      "QUERY_TIMEOUT_MS; under --parallel the create timed out in both " +
      "trials (`Could not create the throwaway volume …`, 30s), and passed " +
      "in the sequential run between them",
    ],
    [
      "tests/git_operations_subprocess_test.ts",
      "each test spawns a real child `deno test` of the milestone command " +
      "suite under a clean environment; the pre-push gate's --parallel " +
      "pass measured both tests over 1s (2.48s total), and an isolated " +
      "re-run took 1.52s and 1.46s, so the child's start-up is the cost " +
      "under test and it competes with parallel workers",
    ],
    [
      "tests/launcher_signal_readiness_test.ts",
      "spawns run.sh and signals it inside a deliberately narrow readiness " +
      "window (STUB_READY_DELAY); its own doc records a descheduled CI " +
      "runner losing exactly that race, and nine competing workers " +
      "deschedule it reliably (`the image was never built`)",
    ],
    [
      "tests/agent_container_context_6099_test.ts",
      "Issue #6099: one test re-runs four test files in a real child " +
      "`deno test` under an agent container's environment, so its cost is " +
      "Deno loading their module graphs plus the push fixtures' own git " +
      "calls. It took 6s alone and 7.7s beside seven other files under " +
      "--parallel, where that child competes with the other workers.",
    ],
  ]);

/**
 * Every file that must stay out of the parallel pass.
 *
 * Three reasons, one list: a file that mutates shared process state races the
 * other workers, a file that measures wall-clock is beaten by them, and a
 * file that races a real subprocess loses when nine of them are competing for
 * the scheduler. All three run in the serial pass, so the gate needs the
 * union and nothing else.
 */
export const PARALLEL_UNSAFE_TEST_FILES: readonly string[] = [
  ...new Set([
    ...PROCESS_STATE_MUTATOR_TEST_FILES,
    ...WALL_CLOCK_TEST_FILES,
    ...SUBPROCESS_TIMING_TEST_FILES.keys(),
  ]),
].sort();

/**
 * Whether `source` mutates process-wide state.
 *
 * `Deno.env.set`, `Deno.env.delete` and `Deno.chdir` all write state shared
 * by every parallel worker in the process, so a file that calls any of them
 * cannot be in the parallel pass. Reading the environment is fine and
 * deliberately not matched.
 *
 * `delete` was missing from the #880 spelling, and four suites reach a
 * mutation only through it — `tests/support/repo_prompts.ts`, the helper
 * that hid 33 more, opens by deleting the prompt-directory variables.
 *
 * This is the leaf predicate. {@link reachesInTestGraph} is what the
 * manifests are actually built from, because a helper's mutation belongs to
 * every test that imports it.
 */
/**
 * `source` with its comments removed (Issue #940).
 *
 * Both classifiers match source text, and prose is not code. Issue #956
 * drained `config_test.ts` and friends by giving `lib/config.ts` an injected
 * env lookup, and the helper it handed them opens:
 *
 * ```ts
 * // The replacement for `Deno.env.set`: a test that needs a module to see …
 * ```
 *
 * Matching that sentence claimed 40-odd suites whose whole point is that they
 * no longer mutate anything, and the drain would then have run forever
 * without ever moving a file into the fast pass. Naming a pattern in order to
 * say "do not do this" must not count as doing it.
 *
 * Block comments go whole. Line comments go only where the `//` does not
 * follow a colon, so a `https://` inside a string literal is not mistaken for
 * one — losing the rest of that line is the dangerous direction, because it
 * could hide a real mutation.
 */
export function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

export function mutatesProcessState(source: string): boolean {
  return /Deno\.env\.(set|delete)|Deno\.chdir/.test(stripComments(source));
}

/**
 * Whether `entry` reaches `matches` through its own source or a helper it
 * imports (Issue #940).
 *
 * A predicate applied to one file's own text stops at the file, and the
 * 92-entry baseline it produced was short by 43.
 * `tests/support/repo_prompts.ts` deletes every prompt-directory variable and
 * calls `Deno.chdir(REPO_ROOT)` **at module scope**, so merely importing it
 * mutates the process; 35 suites import it and 33 of them
 * contain no mutation of their own. Under `--parallel` those 33 would
 * have moved the working directory out from under nine other workers, which
 * is the intermittent red the whole split exists to avoid.
 *
 * The walk stops at the `tests/` boundary on purpose. A shared harness under
 * `tests/support/` is part of the test that imports it. `lib/` is the code
 * under test, and following into it claims 806 of the 1,197 suites — mostly
 * because some function they can reach is *able* to set a variable, not
 * because anything does. That is not a classification, it is a surrender.
 *
 * Pure over an injected source map so it can be tested without a fixture
 * tree, and so the conformance tests and the gate agree by construction.
 */
export function reachesInTestGraph(
  entry: string,
  sources: ReadonlyMap<string, string>,
  matches: (source: string) => boolean,
): boolean {
  const seen = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    const source = sources.get(current);
    if (source === undefined) continue;
    if (matches(source)) return true;
    for (const specifier of relativeImports(source)) {
      const resolved = resolveFrom(current, specifier);
      // Stay inside the test tree: see the note above.
      if (resolved.startsWith("tests/")) pending.push(resolved);
    }
  }
  return false;
}

/** The relative specifiers `source` imports, static and dynamic. */
export function relativeImports(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/from\s+"(\.[^"\n]+)"/g)) {
    found.push(match[1]!);
  }
  for (const match of source.matchAll(/import\(\s*"(\.[^"\n]+)"/g)) {
    found.push(match[1]!);
  }
  return found;
}

/** `tests/a/b.ts` + `../c.ts` → `tests/c.ts`. */
export function resolveFrom(from: string, specifier: string): string {
  const dir = from.slice(0, from.lastIndexOf("/"));
  const segments: string[] = [];
  for (const part of `${dir}/${specifier}`.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") segments.pop();
    else segments.push(part);
  }
  return segments.join("/");
}

/**
 * The `--ignore` value that keeps these files out of the parallel pass.
 *
 * Matches `integrationTestIgnoreArg()` so the two manifests compose into one
 * `--ignore` argument.
 */
export function parallelUnsafeIgnoreArg(
  files: readonly string[] = PARALLEL_UNSAFE_TEST_FILES,
): string {
  return files.join(",");
}
