/**
 * Tests for picking small related issues that could share one PR
 * (Issue #6281).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  bundleAreaKeys,
  isSmallEnoughToBundle,
  selectBundleCompanions,
} from "../lib/issue_bundling.ts";
import type { IssueCandidate } from "../lib/issue_priority.ts";
import { findOldestIssue } from "../lib/find_oldest_issue.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createDiagnostics } from "../lib/issue_finder_logger.ts";
import type { WorkerConfig } from "../types.ts";

const candidate = (
  number: number,
  title: string,
  over: Partial<IssueCandidate> = {},
): IssueCandidate => ({
  repo: "o/r",
  number,
  url: `https://github.com/o/r/issues/${number}`,
  title,
  milestone: "",
  createdAt: `2026-12-${String(10 + (number % 10)).padStart(2, "0")}T00:00:00Z`,
  labelIndex: 0,
  source: "idle-task",
  ...over,
});

Deno.test("area keys: file names and leading subject words (Issue #6281)", () => {
  assertEquals(
    bundleAreaKeys(
      "SECURITY-SCAN.md troubleshooting row shows a suppression marker",
    ),
    ["file:security-scan.md", "subject:security-scan md troubleshooting"],
  );
  assertEquals(
    bundleAreaKeys("Fleet secret scan does not check helper keys"),
    ["subject:fleet secret scan"],
  );
  assertEquals(
    bundleAreaKeys("Fix the lib/foo.ts parser"),
    ["file:foo.ts", "subject:lib foo ts"],
  );
  assertEquals(bundleAreaKeys("Typo"), []);
});

Deno.test("companions: same repo, tier and area, no milestone, oldest first, capped (Issue #6281)", () => {
  const lead = candidate(1, "Fleet secret scan misses a quoted key");
  const pool = [
    lead,
    candidate(5, "Fleet secret scan does not check helper keys"),
    candidate(3, "Fleet secret scan ignores a URL-encoded token"),
    candidate(4, "Fleet secret scan skips CRLF files"),
    candidate(6, "Fleet secret scan misreads tabs"),
    candidate(7, "Fleet secret scan other repo", { repo: "o/other" }),
    candidate(8, "Fleet secret scan other tier", { source: "work-on" }),
    candidate(9, "Fleet secret scan in a milestone", { milestone: "M1" }),
    candidate(10, "Pre-push gate refuses slow tests"),
  ];
  assertEquals(
    selectBundleCompanions(lead, pool, 4).map((c) => c.number),
    [3, 4, 5],
  );
  assertEquals(
    selectBundleCompanions(lead, pool, 2).map((c) => c.number),
    [3],
  );
  // A cap of one, or a lead in a milestone, bundles nothing.
  assertEquals(selectBundleCompanions(lead, pool, 1), []);
  assertEquals(
    selectBundleCompanions({ ...lead, milestone: "M1" }, pool, 4),
    [],
  );
});

Deno.test("small enough: long-job labels and oversized bodies ride alone (Issue #6281)", () => {
  assert(isSmallEnoughToBundle({ body: "Fix one row.", labels: [] }, []));
  assert(
    !isSmallEnoughToBundle({ body: "Fix one row.", labels: ["Size/L"] }, [
      "size/l",
    ]),
  );
  const big = Array.from({ length: 12 }, (_, i) => `- [ ] part ${i}`).join(
    "\n",
  );
  assert(!isSmallEnoughToBundle({ body: big, labels: [] }, []));
});

function makeConfig(
  workDir: string,
  overrides: Partial<WorkerConfig> = {},
): WorkerConfig {
  return {
    ...buildDefaultWorkerConfig(),
    workDir,
    repos: ["o/r"],
    issueLabels: ["top-priority"],
    allowedAuthors: ["alice"],
    shuffleRepos: false,
    ...overrides,
  };
}

const issue = (number: number, title: string) => ({
  number,
  title,
  url: `https://github.com/o/r/issues/${number}`,
  assignees: [],
  labels: [{ name: "top-priority" }],
  createdAt: `2026-12-${10 + number}T00:00:00Z`,
  author: { login: "alice" },
  milestone: null,
  body: "Fix one row.",
});

/**
 * Run the scan over three issues, two of them in the same area, in a private
 * temp directory that is removed afterwards.
 */
async function scan(overrides: Partial<WorkerConfig> = {}) {
  const root = await Deno.makeTempDir({ prefix: "bundle-scan-6281-" });
  try {
    const issues = [
      issue(1, "SECURITY-SCAN.md row shows a rejected marker"),
      issue(2, "SECURITY-SCAN.md table shows a two-line marker"),
      issue(3, "Pre-push gate refuses slow tests"),
    ];
    const timeline = JSON.stringify([{
      event: "labeled",
      label: { name: "top-priority" },
      actor: { login: "alice" },
    }]);
    const gh = (args: string[]): Promise<string> => {
      const command = args.join(" ");
      if (command.includes("timeline")) return Promise.resolve(timeline);
      if (command.includes("issue list")) {
        return Promise.resolve(JSON.stringify(issues));
      }
      return Promise.resolve("[]");
    };
    const lines: string[] = [];
    await Deno.mkdir(`${root}/work`);
    await Deno.mkdir(`${root}/cache`);
    const result = await findOldestIssue(
      makeConfig(`${root}/work`, overrides),
      {
        githubUser: "vibe-bot",
        ghCommandFn: gh,
        diagnostics: createDiagnostics({
          enabled: false,
          write: (m) => lines.push(m),
        }),
        cache: new IssueCache(`${root}/cache`, 600),
      },
    );
    return { result, lines };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("findOldestIssue logs the bundle preview and still selects one issue (Issue #6281)", async () => {
  const { result, lines } = await scan();
  assertEquals(result.found, true, result.summary);
  assert(result.output.startsWith("o/r|1|"), result.output);
  const preview = lines.find((l) => l.includes("bundle-preview"));
  assert(preview, lines.join("\n"));
  assertStringIncludes(preview, "issue=#1 companions=#2");
  // Bundling is on by default, so the companion is offered to the run.
  assertEquals(result.bundleCompanions, [2]);
});

Deno.test("findOldestIssue offers nothing to the run when issue_bundle_max_size is 1 (Issue #6281)", async () => {
  const { result, lines } = await scan({ issueBundleMaxSize: 1 });
  assert(result.output.startsWith("o/r|1|"), result.output);
  assert(lines.some((l) => l.includes("bundle-preview")), lines.join("\n"));
  assertEquals(result.bundleCompanions, undefined);
});

Deno.test("findOldestIssue offers the companions to the run when issue_bundle_max_size is set (Issue #6281)", async () => {
  const { result } = await scan({ issueBundleMaxSize: 2 });
  assert(result.output.startsWith("o/r|1|"), result.output);
  assertEquals(result.bundleCompanions, [2]);
});
