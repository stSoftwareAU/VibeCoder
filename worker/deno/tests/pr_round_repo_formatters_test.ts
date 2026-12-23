/**
 * The repository's formatters run before the PR-feedback and CI-fix pushes
 * (follow-up to #3806, part of #2932).
 *
 * #3806 formats the issue run's changes before its gates. A review-fix or
 * CI-fix round pushes through `commitAndPushPending` instead, whose Step 1b
 * gate only ran `deno fmt --check` — so a formatting-only miss in a fix round
 * failed the push, or (with no pre-flight configured) shipped to CI and cost
 * another round. Both processors now format the round's unpushed commits
 * between Step 1's commit and Step 1b's gate.
 *
 * Composition tests: the REAL processor entry points (`processPrFeedback`,
 * `processCiFailure`) drive the REAL `commitAndPushPending`, the REAL
 * `formatBranchChanges` and the REAL Step 1b gate (`deno fmt --check`, `deno
 * lint`) against a real repository with a real bare remote. Only the agent,
 * GitHub and the remote-landing verification are mocked.
 *
 * Australian English throughout (behaviour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import {
  type PrFeedbackInput,
  type PrFeedbackProcessorDeps,
  processPrFeedback,
} from "../lib/pr_feedback_processor.ts";
import {
  type CiFixInput,
  type CiProcessorDeps,
  processCiFailure,
} from "../lib/pr_ci_processor.ts";
import {
  processSpellingFailure,
  type SpellingFixInput,
  type SpellingProcessorDeps,
} from "../lib/pr_spelling_processor.ts";
import {
  commitAndPushPending,
  REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT,
} from "../lib/git_push.ts";
import { captureBranchHead } from "../lib/branch_head_tracker.ts";
import { runGitCommand } from "../lib/git_timeout.ts";
import {
  createMockDeps,
  type GitDeps,
  type GitHubDeps,
} from "../lib/issue_worker_wiring.ts";
import {
  formatBranchChanges,
  type RepoFormatterDeps,
} from "../lib/repo_formatters.ts";
import type { Logger, RepoConfig } from "../types.ts";
import { isPrLiveStateRead } from "./support/pr_live_state_stub.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;
const REPO = "org/repo";
/** The branch names issue 2523; the PR number is 2524, so they cannot be mixed up. */
const BRANCH = "issue-2523-feedback";
const CITED_SUBJECT = "style: apply repository formatters (Issue #2523)";

const UNFORMATTED_TS = "export const   x  =  1\n";
const FORMATTED_TS = "export const x = 1;\n";
/** Formatting is fine once fixed, but `deno lint` (prefer-const) still fails. */
const LINT_FAILING_TS = "let   y = 1\nexport { y };\n";
/** Markdown `deno fmt` would rewrite (`*` bullets become `-`). */
const UNFORMATTED_MD = "# Guide\n\n*   one\n*   two\n";

/** A configured pre-flight turns on `commitAndPushPending`'s Step 1b gate. */
const GATED: Record<string, RepoConfig> = {
  [REPO]: { preFlight: ["true"] } as unknown as RepoConfig,
};

async function git(args: string[], cwd: string): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: NO_HOST_GIT_CONFIG,
  }).output();
  const stderr = new TextDecoder().decode(out.stderr);
  assertEquals(out.code, 0, `git ${args.join(" ")}: ${stderr}`);
  return new TextDecoder().decode(out.stdout);
}

/** Local identity only: the CI runner has no global user.name. */
async function setIdentity(cwd: string): Promise<void> {
  await git(["config", "user.useConfigOnly", "true"], cwd);
  await git(["config", "user.name", "Fixture"], cwd);
  await git(["config", "user.email", "fixture@example.com"], cwd);
}

interface Fixture {
  tmp: string;
  repo: string;
  upstream: string;
  /** The PR branch tip on the remote before the round. */
  remoteTipBefore: string;
}

/** A VibeCoder-shaped PR branch, already pushed, checked out in a clone. */
async function makeFixture(branch = BRANCH): Promise<Fixture> {
  const tmp = await Deno.makeTempDir({ prefix: "pr_round_fmt_" });
  const upstream = `${tmp}/upstream.git`;
  const repo = `${tmp}/repo`;
  await git(["init", "--bare", "-b", "main", upstream], tmp);
  await git(["clone", upstream, repo], tmp);
  await setIdentity(repo);
  await Deno.mkdir(`${repo}/worker/deno/lib`, { recursive: true });
  await Deno.writeTextFile(`${repo}/worker/deno/deno.json`, "{}\n");
  await Deno.writeTextFile(`${repo}/worker/deno/lib/base.ts`, FORMATTED_TS);
  await git(["add", "."], repo);
  await git(["commit", "-m", "seed"], repo);
  await git(["push", "origin", "main"], repo);
  await git(["checkout", "-b", branch], repo);
  await Deno.writeTextFile(
    `${repo}/worker/deno/lib/feature.ts`,
    "export const feature = true;\n",
  );
  await git(["add", "."], repo);
  await git(["commit", "-m", "Agent work"], repo);
  await git(["push", "-u", "origin", branch], repo);
  const remoteTipBefore = (await git(["rev-parse", branch], upstream)).trim();
  return { tmp, repo, upstream, remoteTipBefore };
}

async function writeFiles(
  repo: string,
  files: Record<string, string>,
): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const slash = path.lastIndexOf("/");
    if (slash > 0) {
      await Deno.mkdir(`${repo}/${path.slice(0, slash)}`, { recursive: true });
    }
    await Deno.writeTextFile(`${repo}/${path}`, content);
  }
}

const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  security: () => {},
  skipReason: () => {},
  timing: () => {},
  scanSummary: () => {},
  workerSummary: () => {},
};

/** Real formatter deps, with git kept away from the host's agent config. */
function realFormatterDeps(): RepoFormatterDeps {
  return {
    runCommand: async (cmd, options) => {
      const out = await new Deno.Command(cmd[0]!, {
        args: cmd.slice(1),
        cwd: options?.cwd,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      const decoder = new TextDecoder();
      return {
        exitCode: out.code,
        output: decoder.decode(out.stdout) + decoder.decode(out.stderr),
      };
    },
    runGitCommand: (args, options) =>
      runGitCommand(args, { ...options, env: NO_HOST_GIT_CONFIG }),
    logger: silentLogger,
    runId: () => "fixture-run",
  };
}

const ghStub: GitHubDeps["runGhCommand"] = ((args: string[]) => {
  if (isPrLiveStateRead(args)) return Promise.resolve("OPEN");
  if (args[0] === "label" && args[1] === "list") return Promise.resolve("[]");
  return Promise.resolve("");
}) as GitHubDeps["runGhCommand"];

const REMOTE_CONFIRMS_PUSH = () =>
  Promise.resolve({
    landed: true,
    localSha: "f".repeat(40),
    remoteSha: "f".repeat(40),
    reason: "verified in test",
  });

/** The `preFlight` spec each real `commitAndPushPending` call was given. */
const observedPreFlights: unknown[] = [];

/**
 * Deps whose agent run is `agent`, and whose final mile is the real
 * `commitAndPushPending` + formatters on the fixture.
 */
function makeDeps(
  agent: () => Promise<void>,
  formatter?: GitDeps["formatBranchChanges"],
) {
  return createMockDeps({
    claude: {
      runClaudeWithRetry: (async () => {
        await agent();
        return { ok: true, value: { output: "Fixed", exitCode: 0 } };
      }) as never,
    },
    github: { runGhCommand: ghStub },
    git: {
      captureBranchHead,
      commitAndPushPending:
        ((...a: Parameters<typeof commitAndPushPending>) => {
          observedPreFlights.push(a[4]);
          return commitAndPushPending(
            a[0],
            a[1],
            { ...a[2], env: NO_HOST_GIT_CONFIG },
            a[3],
            a[4],
            a[5],
            a[6],
          );
        }) as GitDeps["commitAndPushPending"],
      formatBranchChanges: formatter ??
        ((repo, baseRef, _deps, issueNumber) =>
          formatBranchChanges(
            repo,
            baseRef,
            realFormatterDeps(),
            issueNumber,
          )),
    },
  });
}

async function runFeedbackRound(
  fx: Fixture,
  agentFiles: Record<string, string>,
  repoConfigs: Record<string, RepoConfig> | undefined,
  formatter?: GitDeps["formatBranchChanges"],
  branch = BRANCH,
) {
  const input: PrFeedbackInput = {
    repo: REPO,
    prNumber: 2524,
    branchName: branch,
    commentType: "review",
    commentId: "999",
    commentBody: "Please tidy the feature",
  };
  const processorDeps: PrFeedbackProcessorDeps = {
    promptsDir: PROMPTS_DIR,
    logger: silentLogger,
    // The agent leaves its fix uncommitted, as a review round usually does.
    deps: makeDeps(() => writeFiles(fx.repo, agentFiles), formatter),
    workDir: fx.repo,
    workRoot: fx.tmp,
    verifyPushFn: REMOTE_CONFIRMS_PUSH,
    ...(repoConfigs ? { repoConfigs } : {}),
  };
  return await processPrFeedback(input, processorDeps);
}

const remoteFile = (fx: Fixture, path: string) =>
  git(["show", `${BRANCH}:${path}`], fx.upstream);

for (
  const [label, configs] of [
    ["with the Step 1b gate configured", GATED],
    ["with no pre-flight configured", undefined],
  ] as const
) {
  Deno.test({
    name:
      `pr feedback - an unformatted .ts fix is formatted, committed and pushed ${label}; Markdown is untouched`,
    permissions: { read: true, write: true, run: true, env: true },
    async fn() {
      const fx = await makeFixture();
      try {
        const result = await runFeedbackRound(fx, {
          "worker/deno/lib/a.ts": UNFORMATTED_TS,
          "docs/GUIDE.md": UNFORMATTED_MD,
        }, configs);
        assert(result.ok, result.ok ? "" : result.error.message);

        assertEquals(
          await remoteFile(fx, "worker/deno/lib/a.ts"),
          FORMATTED_TS,
        );
        assertEquals(
          await remoteFile(fx, "docs/GUIDE.md"),
          UNFORMATTED_MD,
          "Markdown in the round must be left byte-identical",
        );
        const subjects = await git(
          ["log", "--format=%s", `${fx.remoteTipBefore}..${BRANCH}`],
          fx.upstream,
        );
        assertEquals(subjects.split("\n")[0], CITED_SUBJECT);
      } finally {
        await Deno.remove(fx.tmp, { recursive: true });
      }
    },
  });
}

Deno.test({
  name:
    "pr feedback - a PR branch that names no issue keeps the plain formatter subject (Issue #5759)",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const branch = "feature/tidy";
    const fx = await makeFixture(branch);
    try {
      const result = await runFeedbackRound(
        fx,
        { "worker/deno/lib/a.ts": UNFORMATTED_TS },
        GATED,
        undefined,
        branch,
      );
      assert(result.ok, result.ok ? "" : result.error.message);
      const subjects = await git(
        ["log", "--format=%s", `${fx.remoteTipBefore}..${branch}`],
        fx.upstream,
      );
      assertEquals(
        subjects.split("\n")[0],
        "style: apply repository formatters",
      );
    } finally {
      await Deno.remove(fx.tmp, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "pr feedback - a non-formatting failure still blocks the push after the formatters run",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const fx = await makeFixture();
    try {
      const result = await runFeedbackRound(fx, {
        "worker/deno/lib/a.ts": LINT_FAILING_TS,
      }, GATED);
      assert(result.ok, result.ok ? "" : result.error.message);
      if (result.ok) assertEquals(result.value.changesPushed, false);
      assertEquals(
        (await git(["rev-parse", BRANCH], fx.upstream)).trim(),
        fx.remoteTipBefore,
        "a lint failure must never reach the remote",
      );
    } finally {
      await Deno.remove(fx.tmp, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "pr feedback - a formatter that throws leaves the gate to block the unformatted fix",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const fx = await makeFixture();
    try {
      const result = await runFeedbackRound(
        fx,
        { "worker/deno/lib/a.ts": UNFORMATTED_TS },
        GATED,
        () => Promise.reject(new Error("spawn deno: No such file")),
      );
      assert(result.ok, result.ok ? "" : result.error.message);
      if (result.ok) assertEquals(result.value.changesPushed, false);
      assertEquals(
        (await git(["rev-parse", BRANCH], fx.upstream)).trim(),
        fx.remoteTipBefore,
        "the --check gate still blocks what the formatter did not fix",
      );
    } finally {
      await Deno.remove(fx.tmp, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "ci fix - an unformatted .ts fix the agent committed is formatted and pushed",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const fx = await makeFixture();
    try {
      const input: CiFixInput = {
        repo: REPO,
        prNumber: 2524,
        branchName: BRANCH,
        checkRunId: "67890",
        checkName: "Quality Checks",
        encodedAnnotations: btoa(JSON.stringify([])),
      };
      const processorDeps: CiProcessorDeps = {
        promptsDir: PROMPTS_DIR,
        logger: silentLogger,
        // The agent commits its fix but never pushes it.
        deps: makeDeps(async () => {
          await writeFiles(fx.repo, { "worker/deno/lib/a.ts": UNFORMATTED_TS });
          await git(["add", "."], fx.repo);
          await git(["commit", "-m", "Fix CI"], fx.repo);
        }),
        stateDir: `${fx.tmp}/.ci_check_state`,
        workDir: fx.repo,
        workRoot: fx.tmp,
        verifyPushFn: REMOTE_CONFIRMS_PUSH,
        repoConfigs: GATED,
      };
      const result = await processCiFailure(input, processorDeps);
      assert(result.ok, result.ok ? "" : result.error.message);
      assertEquals(
        await remoteFile(fx, "worker/deno/lib/a.ts"),
        FORMATTED_TS,
      );
      const subjects = await git(
        ["log", "--format=%s", `${fx.remoteTipBefore}..${BRANCH}`],
        fx.upstream,
      );
      assertEquals(subjects.split("\n")[0], CITED_SUBJECT);
    } finally {
      await Deno.remove(fx.tmp, { recursive: true });
    }
  },
});

// The CI-fix and PR-feedback repairs add CI's cargo checks (Issue #4630); the
// gate behind any spec also runs the ShellCheck policy (Issue #4631).
const REPAIR_NO_PRE_FLIGHT_SPEC = REPAIR_CHECKS_WITH_CI_CARGO_PRE_FLIGHT;

Deno.test({
  name:
    "pr feedback - a repo with no pre-flight still gets the repair-with-CI-cargo publication spec, which keeps the ShellCheck policy (Issues #4630, #4631)",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const fx = await makeFixture();
    try {
      observedPreFlights.length = 0;
      const result = await runFeedbackRound(fx, {
        "worker/deno/lib/a.ts": FORMATTED_TS,
      }, undefined);
      assert(result.ok, result.ok ? "" : result.error.message);
      assertEquals(observedPreFlights, [REPAIR_NO_PRE_FLIGHT_SPEC]);
    } finally {
      await Deno.remove(fx.tmp, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "ci fix - a repo with no pre-flight still gets the repair-with-CI-cargo publication spec, which keeps the ShellCheck policy (Issues #4630, #4631)",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const fx = await makeFixture();
    try {
      observedPreFlights.length = 0;
      const result = await processCiFailure({
        repo: REPO,
        prNumber: 2524,
        branchName: BRANCH,
        checkRunId: "67890",
        checkName: "Quality Checks",
        encodedAnnotations: btoa(JSON.stringify([])),
      }, {
        promptsDir: PROMPTS_DIR,
        logger: silentLogger,
        deps: makeDeps(async () => {
          await writeFiles(fx.repo, { "worker/deno/lib/a.ts": FORMATTED_TS });
          await git(["add", "."], fx.repo);
          await git(["commit", "-m", "Fix CI"], fx.repo);
        }),
        stateDir: `${fx.tmp}/.ci_check_state`,
        workDir: fx.repo,
        workRoot: fx.tmp,
        verifyPushFn: REMOTE_CONFIRMS_PUSH,
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      assertEquals(observedPreFlights, [REPAIR_NO_PRE_FLIGHT_SPEC]);
    } finally {
      await Deno.remove(fx.tmp, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "spelling fix - an unformatted .ts fix the agent committed is formatted and pushed (Issue #5169)",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const fx = await makeFixture();
    try {
      const input: SpellingFixInput = {
        repo: REPO,
        prNumber: 2524,
        branchName: BRANCH,
        checkRunId: "67890",
        checkName: "Spelling Check",
        encodedAnnotations: btoa(JSON.stringify([])),
      };
      const processorDeps: SpellingProcessorDeps = {
        promptsDir: PROMPTS_DIR,
        logger: silentLogger,
        // The agent commits its re-wrapped fix but never pushes it.
        deps: makeDeps(async () => {
          await writeFiles(fx.repo, { "worker/deno/lib/a.ts": UNFORMATTED_TS });
          await git(["add", "."], fx.repo);
          await git(["commit", "-m", "Fix spelling"], fx.repo);
        }),
        workDir: fx.repo,
        workRoot: fx.tmp,
        verifyPushFn: REMOTE_CONFIRMS_PUSH,
        repoConfigs: GATED,
      };
      const result = await processSpellingFailure(input, processorDeps);
      assert(result.ok, result.ok ? "" : result.error.message);
      assertEquals(
        await remoteFile(fx, "worker/deno/lib/a.ts"),
        FORMATTED_TS,
      );
      const subjects = await git(
        ["log", "--format=%s", `${fx.remoteTipBefore}..${BRANCH}`],
        fx.upstream,
      );
      assertEquals(subjects.split("\n")[0], CITED_SUBJECT);
    } finally {
      await Deno.remove(fx.tmp, { recursive: true });
    }
  },
});

// Issue #5169: a spelling repair of a repo with no pre-flight commands is gated
// on the cargo checks CI runs. The REAL processor drives the REAL
// `commitAndPushPending` and the REAL `cargo clippy` against a real remote.
const CI_CARGO_WORKFLOW = [
  "name: CI",
  "on:",
  "  pull_request:",
  "jobs:",
  "  rust:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: cargo clippy --all-targets -- -D warnings",
  "",
].join("\n");
const CARGO_TOML =
  '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n';
const RUST_CLEAN = "pub fn value() -> u8 {\n    1\n}\n";
/** Compiles, but `clippy::len_zero` fails CI's `-D warnings`. */
const RUST_CLIPPY_FAILING =
  "pub fn is_blank(v: &[u8]) -> bool {\n    v.len() == 0\n}\n";
const RUST_REPAIRED =
  "pub fn is_blank(v: &[u8]) -> bool {\n    v.is_empty()\n}\n";

async function runCargoSpellingRound(
  fx: Fixture,
  agentCommits: Record<string, string>,
) {
  await writeFiles(fx.repo, {
    ".github/workflows/ci.yml": CI_CARGO_WORKFLOW,
    "Cargo.toml": CARGO_TOML,
    "src/lib.rs": RUST_CLEAN,
  });
  await git(["add", "."], fx.repo);
  await git(["commit", "-m", "Rust crate with CI clippy"], fx.repo);
  await git(["push", "origin", BRANCH], fx.repo);
  const tipBefore = (await git(["rev-parse", BRANCH], fx.upstream)).trim();
  const input: SpellingFixInput = {
    repo: REPO,
    prNumber: 2524,
    branchName: BRANCH,
    checkRunId: "67890",
    checkName: "Spelling Check",
    encodedAnnotations: btoa(JSON.stringify([])),
  };
  const processorDeps: SpellingProcessorDeps = {
    promptsDir: PROMPTS_DIR,
    logger: silentLogger,
    deps: makeDeps(async () => {
      await writeFiles(fx.repo, agentCommits);
      await git(["add", "."], fx.repo);
      await git(["commit", "-m", "Fix spelling"], fx.repo);
    }),
    workDir: fx.repo,
    workRoot: fx.tmp,
    verifyPushFn: REMOTE_CONFIRMS_PUSH,
  };
  const result = await processSpellingFailure(input, processorDeps);
  return { result, tipBefore };
}

Deno.test({
  name:
    "spelling fix - a repair that fails CI's cargo clippy never reaches the remote (Issue #5169)",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const fx = await makeFixture();
    try {
      const { result, tipBefore } = await runCargoSpellingRound(fx, {
        "src/lib.rs": RUST_CLIPPY_FAILING,
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      if (result.ok) assertEquals(result.value.changesPushed, false);
      assertEquals(
        (await git(["rev-parse", BRANCH], fx.upstream)).trim(),
        tipBefore,
        "a clippy failure must never reach the remote",
      );
    } finally {
      await Deno.remove(fx.tmp, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "spelling fix - a repair that passes CI's cargo clippy is pushed (Issue #5169)",
  permissions: { read: true, write: true, run: true, env: true },
  async fn() {
    const fx = await makeFixture();
    try {
      const { result } = await runCargoSpellingRound(fx, {
        "src/lib.rs": RUST_REPAIRED,
      });
      assert(result.ok, result.ok ? "" : result.error.message);
      if (result.ok) assertEquals(result.value.changesPushed, true);
      assertEquals(await remoteFile(fx, "src/lib.rs"), RUST_REPAIRED);
    } finally {
      await Deno.remove(fx.tmp, { recursive: true });
    }
  },
});
