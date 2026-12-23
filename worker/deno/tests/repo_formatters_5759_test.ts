/**
 * The formatter tidy-up commit subject cites the run's issue when the run
 * knows it, and stays plain when it does not (Issue #5759).
 *
 * Real git and real `deno fmt` against a throwaway repository.
 *
 * Australian English throughout (behaviour).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  createRepoFormatterDeps,
  formatBeforeGate,
  formatBranchChanges,
  type RepoFormatterDeps,
  runRepoFormatters,
} from "../lib/repo_formatters.ts";
import type { Logger } from "../types.ts";
import { gitOk } from "./support/git_repo_fixture.ts";
import { runShieldedGit } from "./support/no_host_git_config.ts";

const PLAIN = "style: apply repository formatters";
const CITED = "style: apply repository formatters (Issue #5759)";
const ARCHIVE_SUMMARY = "docs/archive/pr-summaries/pr-summary-5759.md";
const UNFORMATTED_TS = "export const x   =  1\n";
const UNFORMATTED_MD = "# Title\n\n*   one\n*   two\n";

async function writeFile(
  repo: string,
  path: string,
  body: string,
): Promise<void> {
  const absolute = `${repo}/${path}`;
  await Deno.mkdir(absolute.slice(0, absolute.lastIndexOf("/")), {
    recursive: true,
  });
  await Deno.writeTextFile(absolute, body);
}

/** A repository with a Deno config, its own identity, and one seed commit. */
async function initRepo(repo: string): Promise<string> {
  await Deno.mkdir(repo);
  await gitOk(["init", "-b", "main"], repo);
  await gitOk(["config", "user.useConfigOnly", "true"], repo);
  await gitOk(["config", "user.name", "Fixture"], repo);
  await gitOk(["config", "user.email", "fixture@example.com"], repo);
  await writeFile(repo, "deno.json", "{}\n");
  await gitOk(["add", "."], repo);
  await gitOk(["commit", "-m", "seed"], repo);
  return (await gitOk(["rev-parse", "HEAD"], repo)).trim();
}

async function commitAll(repo: string): Promise<void> {
  await gitOk(["add", "."], repo);
  await gitOk(["commit", "-m", "Agent work"], repo);
}

function recordingLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const record = (message: string) => {
    lines.push(message);
  };
  return {
    lines,
    info: record,
    warn: record,
    error: record,
    debug: record,
    security: (event, details) => record(`${event} ${details}`),
    skipReason: (code, details) => record(`${code} ${details}`),
    timing: () => {},
    scanSummary: () => {},
    workerSummary: () => {},
  };
}

function shieldedDeps(logger: Logger): RepoFormatterDeps {
  return {
    ...createRepoFormatterDeps(),
    runGitCommand: runShieldedGit,
    logger,
    runId: () => "fixture-run-5759",
  };
}

const headSubject = async (repo: string) =>
  (await gitOk(["log", "-1", "--format=%s"], repo)).trim();

Deno.test("runRepoFormatters cites the issue in the commit subject and keeps the run-id trailer (Issue #5759)", async () => {
  const root = await Deno.makeTempDir({ prefix: "fmt5759-run-" });
  try {
    const repo = `${root}/repo`;
    await initRepo(repo);
    await writeFile(repo, "src/a.ts", UNFORMATTED_TS);
    await commitAll(repo);

    const result = await runRepoFormatters(
      repo,
      ["src/a.ts"],
      shieldedDeps(recordingLogger()),
      5759,
    );

    assertEquals(result.committed, true);
    assertEquals(await headSubject(repo), CITED);
    assertEquals(
      (await gitOk([
        "log",
        "-1",
        "--format=%(trailers:key=Vibe-Coder-Run-Id,valueonly)",
      ], repo)).trim(),
      "fixture-run-5759",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("runRepoFormatters keeps the plain subject when the run has no issue (Issue #5759)", async () => {
  const root = await Deno.makeTempDir({ prefix: "fmt5759-plain-" });
  try {
    const repo = `${root}/repo`;
    await initRepo(repo);
    await writeFile(repo, "src/a.ts", UNFORMATTED_TS);
    await commitAll(repo);

    const result = await runRepoFormatters(
      repo,
      ["src/a.ts"],
      shieldedDeps(recordingLogger()),
    );

    assertEquals(result.committed, true);
    assertEquals(await headSubject(repo), PLAIN);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

/** Run `formatBeforeGate` over a branch changing both code and an archive note. */
async function formatBranch(
  root: string,
  issueNumber: number | null,
): Promise<{ subjects: string[]; lines: string[] }> {
  const repo = `${root}/repo`;
  const baseRef = await initRepo(repo);
  await writeFile(repo, "src/a.ts", UNFORMATTED_TS);
  await writeFile(repo, ARCHIVE_SUMMARY, UNFORMATTED_MD);
  await commitAll(repo);

  const logger = recordingLogger();
  const formatterDeps = shieldedDeps(logger);
  await formatBeforeGate(
    {
      git: {
        formatBranchChanges: (path, ref, _deps, issue) =>
          formatBranchChanges(path, ref, formatterDeps, issue),
      },
      logger,
      formatterDeps,
    },
    repo,
    baseRef,
    { issueNumber },
  );

  const subjects = (await gitOk(
    ["log", "--format=%s", `${baseRef}..HEAD`],
    repo,
  )).trim().split("\n");
  assert(subjects.length === 3, logger.lines.join("\n"));
  return { subjects, lines: logger.lines };
}

Deno.test("formatBeforeGate cites the issue on both formatter commits and in its log (Issue #5759)", async () => {
  const root = await Deno.makeTempDir({ prefix: "fmt5759-gate-" });
  try {
    const { subjects, lines } = await formatBranch(root, 5759);
    assertEquals(subjects, [CITED, CITED, "Agent work"]);
    assertStringIncludes(lines.join("\n"), CITED);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("formatBeforeGate keeps both formatter commits plain when the run has no issue (Issue #5759)", async () => {
  const root = await Deno.makeTempDir({ prefix: "fmt5759-gate-plain-" });
  try {
    const { subjects, lines } = await formatBranch(root, null);
    assertEquals(subjects, [PLAIN, PLAIN, "Agent work"]);
    const joined = lines.join("\n");
    assertStringIncludes(joined, PLAIN);
    assertEquals(joined.includes("(Issue #null)"), false, joined);
    assertEquals(joined.includes(`${PLAIN} (Issue`), false, joined);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
