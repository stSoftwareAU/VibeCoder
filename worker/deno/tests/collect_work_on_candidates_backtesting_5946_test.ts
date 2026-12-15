/**
 * Backtesting routing in `collectWorkOnCandidates` (Issue #5946).
 *
 * An issue labelled `backtesting` belongs to the backtesting fleet: the generic
 * fleet must neither claim it nor strip its `work-on` label.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import { assertEquals } from "@std/assert";
import { collectWorkOnCandidates } from "../lib/collect_work_on_candidates.ts";
import { IssueCache } from "../lib/issue_cache.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createDiagnostics } from "../lib/issue_finder_logger.ts";
import { createIssueFetcher } from "../lib/issue_finder_common.ts";

interface Spec {
  number: number;
  title: string;
  labels: string[];
}

async function run(specs: Spec[]) {
  const removed: string[][] = [];
  const lines: string[] = [];
  const gh = (args: string[]): Promise<string> => {
    const command = args.join(" ");
    if (args[0] === "issue" && args[1] === "edit") {
      if (args.includes("--remove-label")) removed.push(args);
      return Promise.resolve("");
    }
    if (command.includes("issue list")) {
      return Promise.resolve(JSON.stringify(specs.map((s) => ({
        number: s.number,
        title: s.title,
        url: `https://github.com/owner/repo/issues/${s.number}`,
        assignees: [],
        labels: s.labels.map((name) => ({ name })),
        createdAt: "2024-06-01T00:00:00Z",
        author: { login: "alice" },
        milestone: null,
        body: "",
      }))));
    }
    if (command.includes("number,state,title")) {
      return Promise.resolve(
        JSON.stringify({ number: 1, state: "OPEN", title: "" }),
      );
    }
    if (command.includes("title,body")) {
      return Promise.resolve(JSON.stringify({ title: "", body: "" }));
    }
    if (command.includes("--json body")) {
      return Promise.resolve(JSON.stringify({ body: "" }));
    }
    if (command.includes("timeline") || command.includes("timelineItems")) {
      return Promise.resolve(JSON.stringify([{
        event: "labeled",
        label: { name: "work-on" },
        actor: { login: "alice" },
        created_at: "2024-05-01T00:00:00Z",
      }]));
    }
    return Promise.resolve("[]");
  };
  const workDir = Deno.makeTempDirSync({
    prefix: "work-on-backtesting-workdir-",
  });
  const cacheDir = Deno.makeTempDirSync({
    prefix: "work-on-backtesting-cache-",
  });
  try {
    const config = {
      ...buildDefaultWorkerConfig(),
      fleetPrSlots: 1,
      repos: ["owner/repo"],
      allowedAuthors: ["alice"],
      shuffleRepos: false,
      workDir,
    };
    const cache = new IssueCache(cacheDir, 600);
    const result = await collectWorkOnCandidates(
      "owner/repo",
      config,
      {
        githubUser: "bot",
        ghCommandFn: gh,
        cache,
        diagnostics: createDiagnostics({
          enabled: true,
          write: (l) => lines.push(l),
        }),
      },
      [],
      [],
      createIssueFetcher(gh),
      [],
    );
    return { result, removed, lines };
  } finally {
    Deno.removeSync(workDir, { recursive: true });
    Deno.removeSync(cacheDir, { recursive: true });
  }
}

Deno.test(
  "collectWorkOnCandidates - a work-on issue also labelled backtesting is not a candidate (Issue #5946)",
  async () => {
    const { result, lines } = await run([
      {
        number: 10,
        title: "Backtest sweep",
        labels: ["work-on", "backtesting"],
      },
      { number: 11, title: "Plain work", labels: ["work-on"] },
    ]);
    assertEquals(result.candidates.map((c) => c.number), [11]);
    assertEquals(
      lines.some((l) =>
        l.includes("issue=#10") && l.includes("backtesting-routed")
      ),
      true,
      `expected a backtesting-routed skip for #10, got: ${lines.join("\n")}`,
    );
  },
);

Deno.test(
  "collectWorkOnCandidates - a milestone tracker carrying work-on and backtesting keeps its work-on label (Issue #5946)",
  async () => {
    const { result, removed } = await run([
      {
        number: 20,
        title: "Merge milestone 'v21' to main",
        labels: ["work-on", "backtesting"],
      },
    ]);
    assertEquals(result.candidates, []);
    assertEquals(removed, []);
  },
);

Deno.test(
  "collectWorkOnCandidates - a plain milestone tracker still has its dead work-on label stripped (Issue #5946 control)",
  async () => {
    const { removed } = await run([
      {
        number: 21,
        title: "Merge milestone 'v21' to main",
        labels: ["work-on"],
      },
    ]);
    assertEquals(removed.length, 1);
    assertEquals(removed[0]?.includes("work-on"), true);
  },
);
