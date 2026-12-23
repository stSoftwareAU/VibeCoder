/**
 * Issue #6090: a container wedged in a PR-feedback pass hard-killed with its
 * callback sent as `unknown#0`, because the pass logged no `owner/repo#N` for
 * the hard-kill report (or the log archiver) to read.
 *
 * Protects: every line of a PR-feedback pass, the agent turn included, carries
 * `[pr owner/repo#N]`, so the evidence's log tail names the PR; and the tag
 * does not leak onto lines logged after the pass; and a memory-guard line
 * logged under that tag still counts as a guard action in the hard-kill
 * report's **Memory guards** fact.
 */

import { assert, assertEquals } from "@std/assert";
import {
  type PrFeedbackInput,
  type PrFeedbackProcessorDeps,
  processPrFeedback,
} from "../lib/pr_feedback_processor.ts";
import {
  type ClaudeDeps,
  createMockDeps,
  type GitDeps,
} from "../lib/issue_worker_wiring.ts";
import { createLogger } from "../lib/logger.ts";
import {
  HARD_KILL_EVIDENCE_VERSION,
  type HardKillEvidence,
} from "../lib/hard_kill_evidence.ts";
import {
  hardKillSignature,
  hardKillTerminalRun,
} from "../lib/hard_kill_report.ts";
import { hardKillMemoryGuards } from "../lib/hard_kill_guest_facts.ts";
import { guestMemoryFloorReason } from "../lib/guest_memory_floor.ts";
import { isPrLiveStateRead } from "./support/pr_live_state_stub.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;
const TAG = "[pr stSoftwareAU/GRQ-AutoTrader#9314]";
const PROGRESS =
  "[agent-progress] pr_feedback: 3m19s elapsed · 12 tool calls (last: Bash cargo test, 8s ago)";

const INPUT: PrFeedbackInput = {
  repo: "stSoftwareAU/GRQ-AutoTrader",
  prNumber: 9314,
  commentType: "review",
  commentId: "7935072007",
  branchName: "issue-9314-x",
  commentBody: "Please fix this.",
};

/** Run one pass with the real logger; `atAgent` runs inside the agent turn. */
async function runPass(
  atAgent: (
    logger: ReturnType<typeof createLogger>,
    lines: string[],
  ) => Promise<void>,
): Promise<{ lines: string[]; logger: ReturnType<typeof createLogger> }> {
  const lines: string[] = [];
  const logger = createLogger({ write: (m) => lines.push(m), host: "" });
  const workDir = await Deno.makeTempDir();
  const deps = createMockDeps({
    claude: {
      runClaudeWithRetry: (async () => {
        await atAgent(logger, lines);
        return {
          ok: true,
          value: { output: "", exitCode: 0, timedOut: false },
        };
      }) as unknown as ClaudeDeps["runClaudeWithRetry"],
    },
    github: {
      runGhCommand: (args: string[]) => {
        if (isPrLiveStateRead(args)) return Promise.resolve("OPEN");
        if (args[0] === "label" && args[1] === "list") {
          return Promise.resolve("[]");
        }
        return Promise.resolve("");
      },
    },
    git: {
      commitAndPushPending: (() =>
        Promise.resolve({
          ok: true,
          value: {
            committedNewChanges: false,
            commitsPushed: 0,
            finalUnpushedCount: 0,
          },
        })) as unknown as GitDeps["commitAndPushPending"],
    },
  });
  const processorDeps: PrFeedbackProcessorDeps = {
    promptsDir: PROMPTS_DIR,
    logger,
    deps,
    workDir,
    workRoot: workDir,
  };
  try {
    const result = await processPrFeedback(INPUT, processorDeps);
    assertEquals(result.ok, true);
  } finally {
    await Deno.remove(workDir, { recursive: true });
  }
  return { lines, logger };
}

function makeEvidence(tail: string[]): HardKillEvidence {
  return {
    version: HARD_KILL_EVIDENCE_VERSION,
    capturedAt: "2026-10-25T01:30:00.000Z",
    host: "GRQ-3",
    container: "vibe-coder-21496",
    runId: "vibe-mxyfrw49-fd1553",
    trigger: "watchdog",
    reason: "the launcher's 8100s watchdog deadline expired",
    lastLogLine: tail.at(-1) ?? "",
    lastLogTimestamp: "2026-10-25 01:27:18Z",
    lastToolCall: "Bash: cargo test",
    evidence: {
      workerLogTail: tail.join("\n"),
      agentTranscriptTail: "",
      bootLogs: "boot ok",
      guest: {
        ps: "PID CMD\n1 init",
        meminfo: "MemTotal: 1024 kB",
        pressureCpu: "some avg10=0.00",
        pressureMemory: "some avg10=0.00",
        pressureIo: "some avg10=0.00",
      },
      hostState: {
        disk: "available=3435973837 total=493921239040",
        memory: "level=normal available=8589934592 total=17179869184",
      },
    },
  };
}

Deno.test("processPrFeedback tags the agent turn with the PR so a hard kill names it (Issue #6090)", async () => {
  let tailAtAgent: string[] = [];
  const { lines } = await runPass(async (logger, captured) => {
    await Promise.resolve(); // an async continuation, as a real agent turn is
    logger.info(PROGRESS);
    tailAtAgent = [...captured];
  });
  assert(
    tailAtAgent.at(-1)?.includes(
      `] INFO: ${TAG} [agent-progress] pr_feedback:`,
    ),
    String(tailAtAgent.at(-1)),
  );
  const processing = lines.find((l) => l.includes("Processing PR feedback"));
  assert(
    processing?.includes(`INFO: ${TAG} Processing PR feedback`),
    processing,
  );

  const ev = makeEvidence(tailAtAgent);
  const run = hardKillTerminalRun(ev, hardKillSignature(ev));
  assertEquals(run.repo, "stSoftwareAU/GRQ-AutoTrader");
  assertEquals(run.issueNumber, 9314);
  assertEquals(run.phase, "pr-feedback");
});

Deno.test("a line logged after processPrFeedback returns carries no PR tag (Issue #6090)", async () => {
  const { lines, logger } = await runPass(() => Promise.resolve());
  assert(lines.some((l) => l.includes(TAG)), "no line carried the PR tag");
  logger.info("next cycle");
  const last = lines.at(-1) ?? "";
  assert(last.endsWith("] INFO: next cycle"), last);
  assertEquals(last.includes("[pr "), false);
});

Deno.test("a memory-guard line logged during processPrFeedback still counts in the hard-kill report (Issue #6090)", async () => {
  const MIB = 1024 * 1024;
  let tailAtAgent: string[] = [];
  await runPass(async (logger, captured) => {
    await Promise.resolve();
    logger.warn(guestMemoryFloorReason(100 * MIB, 300 * MIB, 3));
    tailAtAgent = [...captured];
  });
  const guard = tailAtAgent.at(-1) ?? "";
  assert(guard.includes(`] WARNING: ${TAG} [GUEST_MEMORY_FLOOR]`), guard);
  assert(
    hardKillMemoryGuards(makeEvidence(tailAtAgent)).startsWith(
      "guest memory floor stopped the agent (logged ",
    ),
    hardKillMemoryGuards(makeEvidence(tailAtAgent)),
  );
});
