/**
 * After a pushed CI fix the processor dismisses the fleet reviewer's stale
 * approval when the fix changed anything but the PR summary file, and still
 * re-arms auto-merge when that dismissal fails (Issue #5843).
 */
import { assert, assertEquals } from "@std/assert";
import { type CiFixInput, processCiFailure } from "../lib/pr_ci_processor.ts";
import type { CiProcessorDeps } from "../lib/pr_ci_processor.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import type {
  ClaudeDeps,
  GitDeps,
  PrDeps,
} from "../lib/issue_worker_wiring.ts";
import { REVIEW_MARKER } from "../lib/fleet_review_hold.ts";
import type { Logger } from "../types.ts";
import { openPrGh } from "./support/pr_live_state_stub.ts";

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;
const BEFORE = "1".repeat(40);
const HEAD = "2".repeat(40);
const FLEET_REVIEW_ID = 77;
const HUMAN_REVIEW_ID = 88;
const SUMMARY_PATH = "docs/archive/pr-summaries/pr-summary-42.md";

function input(): CiFixInput {
  return {
    repo: "org/repo",
    prNumber: 42,
    branchName: "issue-42-fix-bug",
    checkRunId: "67890",
    checkName: "CI / test",
    encodedAnnotations: btoa(JSON.stringify([])),
  };
}

/** A review the fake `gh` holds; a valid dismissal flips its `state`. */
interface FakeReview {
  id: number;
  state: string;
  commit_id: string;
  body: string;
}

/** A dismissal the fake accepted: the review it named and its message. */
interface Dismissal {
  id: number;
  message: string;
}

/**
 * Reads a write's argv as a dismissal, or names what is wrong with it. A
 * dismissal is `api -X PUT repos/org/repo/pulls/42/reviews/<id>/dismissals
 * -f event=DISMISS -f message=<non-empty text>`.
 */
function readDismissal(args: string[]): Dismissal {
  if (args[0] !== "api" || args[1] !== "-X" || args[2] !== "PUT") {
    throw new Error(
      `expected "api -X PUT", got "${args.slice(0, 3).join(" ")}"`,
    );
  }
  const path = /^repos\/org\/repo\/pulls\/42\/reviews\/(\d+)\/dismissals$/
    .exec(args[3] ?? "");
  if (path === null) {
    throw new Error(`expected a dismissal path, got "${args[3] ?? ""}"`);
  }
  const rest = args.slice(4);
  const fields: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== "-f" || rest[i + 1] === undefined) {
      throw new Error(`expected "-f <field>" at "${rest[i] ?? ""}"`);
    }
    fields.push(rest[i + 1]!);
  }
  if (fields.length !== 2) {
    throw new Error(
      `expected exactly event and message fields, got ${fields.length}`,
    );
  }
  if (!fields.includes("event=DISMISS")) {
    throw new Error(`expected event=DISMISS, got "${fields.join(" ")}"`);
  }
  const message = fields.find((f) => f.startsWith("message="))
    ?.slice("message=".length) ?? "";
  if (message.trim() === "") {
    throw new Error("the dismissal carries no non-empty message");
  }
  return { id: Number(path[1]), message };
}

interface Harness {
  deps: CiProcessorDeps;
  ghCalls: string[][];
  errors: string[];
  autoMergeCalls: () => number;
  /** The PR's reviews as the fake holds them now. */
  reviews: FakeReview[];
  /** Dismissals the fake accepted, in order. */
  dismissals: Dismissal[];
  /** Malformed writes the fake refused, each naming what was wrong. */
  faults: string[];
}

function harness(tmpDir: string, options: {
  /** The paths `git diff` reports as changed. */
  changed: string[];
  failDismissal?: boolean;
  beforeSha?: string | undefined;
  /**
   * What successive PR reads report as the head before they report the pushed
   * head: GitHub's PR view lags a verified push.
   */
  laggingHeads?: string[];
}): Harness {
  const lagging = [...(options.laggingHeads ?? [])];
  const ghCalls: string[][] = [];
  const errors: string[] = [];
  const reviews: FakeReview[] = [
    {
      id: FLEET_REVIEW_ID,
      state: "APPROVED",
      commit_id: BEFORE,
      body: `_${REVIEW_MARKER}._`,
    },
    { id: HUMAN_REVIEW_ID, state: "APPROVED", commit_id: BEFORE, body: "LGTM" },
  ];
  const dismissals: Dismissal[] = [];
  const faults: string[] = [];
  let autoMerge = 0;
  const logger: Logger = {
    info: () => {},
    warn: (message) => {
      errors.push(message);
    },
    error: () => {},
    debug: () => {},
    security: () => {},
    skipReason: () => {},
    timing: () => {},
    scanSummary: () => {},
    workerSummary: () => {},
  };
  const gh = openPrGh((args) => {
    ghCalls.push(args);
    if (args.includes("-X")) {
      let dismissal: Dismissal;
      try {
        dismissal = readDismissal(args);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        faults.push(message);
        return Promise.reject(new Error(message));
      }
      const review = reviews.find((r) => r.id === dismissal.id);
      if (review === undefined) {
        return Promise.reject(new Error(`no review ${dismissal.id}`));
      }
      if (options.failDismissal) {
        return Promise.reject(new Error("HTTP 422"));
      }
      review.state = "DISMISSED";
      dismissals.push(dismissal);
      return Promise.resolve("{}");
    }
    if (args[0] === "api" && args[1] === "repos/org/repo/pulls/42") {
      return Promise.resolve(`${lagging.shift() ?? HEAD}\n`);
    }
    if (args[0] === "api" && args[1] === "repos/org/repo/pulls/42/reviews") {
      return Promise.resolve(JSON.stringify([reviews.map((r) => ({ ...r }))]));
    }
    return Promise.resolve("");
  });
  const deps = createMockDeps({
    claude: {
      runClaudeWithRetry: (() =>
        Promise.resolve({
          ok: true,
          value: { output: "Fixed CI", exitCode: 0, timedOut: false },
        })) as unknown as ClaudeDeps["runClaudeWithRetry"],
    },
    github: { runGhCommand: gh },
    pr: {
      enableAutoMerge: (() => {
        autoMerge++;
        return Promise.resolve();
      }) as unknown as PrDeps["enableAutoMerge"],
    },
    git: {
      ...("beforeSha" in options
        ? {
          captureBranchHead: (() =>
            options.beforeSha === undefined
              ? Promise.resolve({ ok: false, error: new Error("no head") })
              : Promise.resolve({
                ok: true,
                value: options.beforeSha,
              })) as unknown as GitDeps["captureBranchHead"],
        }
        : {
          captureBranchHead: (() =>
            Promise.resolve({
              ok: true,
              value: BEFORE,
            })) as unknown as GitDeps["captureBranchHead"],
        }),
      commitAndPushPending: (() =>
        Promise.resolve({
          ok: true,
          value: {
            committedNewChanges: false,
            commitsPushed: 1,
            finalUnpushedCount: 0,
          },
        })) as unknown as GitDeps["commitAndPushPending"],
      runGitCommand: ((args: string[]) => {
        const nul = (items: string[]) => items.map((i) => `${i}\0`).join("");
        if (args[0] === "rev-parse") {
          return Promise.resolve({
            ok: true,
            value: { code: 0, stdout: `${HEAD}\n`, stderr: "" },
          });
        }
        if (args[0] === "diff" && args.includes("--name-only")) {
          return Promise.resolve({
            ok: true,
            value: { code: 0, stdout: nul(options.changed), stderr: "" },
          });
        }
        return Promise.resolve({
          ok: true,
          value: { code: 0, stdout: "", stderr: "" },
        });
      }) as unknown as GitDeps["runGitCommand"],
    },
  });
  return {
    deps: {
      promptsDir: PROMPTS_DIR,
      logger,
      deps,
      stateDir: `${tmpDir}/.ci_check_state`,
      workDir: tmpDir,
      workRoot: tmpDir,
      verifyPushFn: () =>
        Promise.resolve({
          landed: true,
          localSha: "f".repeat(40),
          remoteSha: "f".repeat(40),
          reason: "verified in test",
        }),
      syncPrBodyFn: () =>
        Promise.resolve({
          ok: true,
          value: { status: "updated", issueNumber: 42 },
        }),
    } as CiProcessorDeps,
    ghCalls,
    errors,
    autoMergeCalls: () => autoMerge,
    reviews,
    dismissals,
    faults,
  };
}

/** Runs a test body with a real, writable work directory. */
async function withWorkDir(body: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "ci-stale-5843-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

const puts = (calls: string[][]) => calls.filter((c) => c.includes("-X"));
/** Each review as `id:state`, so a test asserts the final states at once. */
const states = (reviews: FakeReview[]) =>
  reviews.map((r) => `${r.id}:${r.state}`);

Deno.test("a pushed behavioural CI fix dismisses the stale fleet approval", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, { changed: ["src/a.ts"] });
    const result = await processCiFailure(input(), h.deps);
    assertEquals(result.ok, true);
    assertEquals(h.faults, []);
    assertEquals(
      states(h.reviews),
      [`${FLEET_REVIEW_ID}:DISMISSED`, `${HUMAN_REVIEW_ID}:APPROVED`],
    );
    assertEquals(h.dismissals.map((d) => d.id), [FLEET_REVIEW_ID]);
    assert(
      h.dismissals[0]!.message.includes("CI repair"),
      h.dismissals[0]!.message,
    );
    assertEquals(h.autoMergeCalls(), 1);
  }));

Deno.test("a pushed CI fix that changes only the PR summary file keeps the approval and makes no review calls", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, { changed: [SUMMARY_PATH] });
    await processCiFailure(input(), h.deps);
    assertEquals(puts(h.ghCalls).length, 0);
    assertEquals(h.ghCalls.some((c) => c[1]?.endsWith("/reviews")), false);
    assertEquals(
      states(h.reviews),
      [`${FLEET_REVIEW_ID}:APPROVED`, `${HUMAN_REVIEW_ID}:APPROVED`],
    );
  }));

Deno.test("an uncaptured pre-repair head fails closed to a dismissal", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, {
      changed: [],
      beforeSha: undefined,
    });
    await processCiFailure(input(), h.deps);
    assertEquals(h.faults, []);
    assertEquals(h.dismissals.map((d) => d.id), [FLEET_REVIEW_ID]);
    assertEquals(
      states(h.reviews),
      [`${FLEET_REVIEW_ID}:DISMISSED`, `${HUMAN_REVIEW_ID}:APPROVED`],
    );
  }));

Deno.test("a failed dismissal is logged as a warning and auto-merge is still re-armed", () =>
  withWorkDir(async (dir) => {
    const h = harness(dir, {
      changed: ["src/a.ts"],
      failDismissal: true,
    });
    const result = await processCiFailure(input(), h.deps);
    assertEquals(result.ok, true);
    assertEquals(h.faults, []);
    assertEquals(
      states(h.reviews),
      [`${FLEET_REVIEW_ID}:APPROVED`, `${HUMAN_REVIEW_ID}:APPROVED`],
    );
    assert(
      h.errors.some((m) =>
        m.startsWith("Could not dismiss stale fleet approvals") &&
        m.includes("the approval stands")
      ),
      JSON.stringify(h.errors),
    );
    assertEquals(h.autoMergeCalls(), 1);
  }));

Deno.test("a PR read still at the pre-push head does not keep the stale approval (Issue #5843 review)", () =>
  withWorkDir(async (dir) => {
    // The fleet approval is of BEFORE, and GitHub's PR read still reports
    // BEFORE straight after the verified push of HEAD.
    const h = harness(dir, { changed: ["src/a.ts"], laggingHeads: [BEFORE] });
    const result = await processCiFailure(input(), h.deps);
    assertEquals(result.ok, true);
    assertEquals(h.faults, []);
    assertEquals(
      states(h.reviews),
      [`${FLEET_REVIEW_ID}:DISMISSED`, `${HUMAN_REVIEW_ID}:APPROVED`],
    );
    assertEquals(h.autoMergeCalls(), 1);
  }));
