/**
 * The intent revalidation record on the fleet route (Issue #5690).
 *
 * Drives the production `processIssue` to the worker boundary, so the record
 * the worker hands the agent is rendered from the `gh` reads the production
 * path actually makes, not from a record a test fed in directly. The `gh` fake
 * answers only the argument shapes the revalidation reads; any other call
 * throws, so a mismatch shows up as a failure rather than a silent empty answer.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { createLogger } from "../lib/logger.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { createMockDeps } from "../lib/issue_worker_wiring.ts";
import { captureContentSnapshot } from "../lib/content_approval_tracker.ts";
import { resolveContentApprovalStateDir } from "../lib/content_approval_state_dir.ts";
import { envFrom } from "./support/env_lookup.ts";

const REPO = "org/repo";
const ISSUE = 42;
const TITLE = "Fix login bug";
const BODY = "Fix src/auth.ts";
const CREATED_AT = "2026-11-01T00:00:00Z";
const HEAD_SHA = "9f2c4e1ab07d3c58e6f1a2b3c4d5e6f708192a3b";
const HEAD_SHORT = HEAD_SHA.slice(0, 12);
const SUBJECT = "Rewrite auth session handling (#5700)";

type GhRunner = (args: string[]) => Promise<string>;

/**
 * A `gh` fake for the reads the revalidation makes. `createdAtError`, when set,
 * makes the issue `created_at` read fail. Anything it does not recognise throws,
 * naming the exact argument set.
 */
function fakeGh(createdAtError?: Error): GhRunner {
  return (args) => {
    if (args[0] === "issue" && args[1] === "view") {
      return Promise.resolve(
        JSON.stringify({
          title: TITLE,
          body: BODY,
          author: { login: "test-user" },
          labels: [{ name: "work-on" }],
          comments: [],
          state: "OPEN",
        }),
      );
    }
    if (args[0] === "api") {
      const endpoint = args[1] ?? "";
      const jq = args[args.indexOf("--jq") + 1];
      if (
        endpoint === `repos/${REPO}/issues/${ISSUE}` && jq === ".created_at"
      ) {
        if (createdAtError) return Promise.reject(createdAtError);
        return Promise.resolve(CREATED_AT);
      }
      if (endpoint === `repos/${REPO}` && jq === ".default_branch") {
        return Promise.resolve("main");
      }
      if (endpoint === `repos/${REPO}/commits/main` && jq === ".sha") {
        return Promise.resolve(HEAD_SHA);
      }
      if (
        endpoint.startsWith(`repos/${REPO}/commits?sha=main&since=`) &&
        jq === '.[] | .sha + "\t" + (.commit.message | split("\n")[0])'
      ) {
        const query = new URLSearchParams(endpoint.split("?")[1]);
        const path = query.get("path");
        if (path === "src/auth.ts") {
          return Promise.resolve(`${HEAD_SHA}\t${SUBJECT}`);
        }
        if (path === "INTENT.md") return Promise.resolve("");
      }
    }
    return Promise.reject(
      new Error(
        `unexpected gh call in the intent revalidation test: ${
          JSON.stringify(args)
        }`,
      ),
    );
  };
}

/**
 * Run one issue through the production `processIssue` and return the intent
 * revalidation record the worker handed to `workOnIssue`.
 */
async function processAndCaptureRecord(
  gh: GhRunner,
): Promise<string | undefined> {
  const root = await Deno.makeTempDir({ prefix: "intent-run-core-" });
  try {
    const config = {
      ...buildDefaultWorkerConfig(),
      workDir: root,
      allowedAuthors: ["test-user"],
    };
    const snapshot = await captureContentSnapshot(
      resolveContentApprovalStateDir(root),
      REPO,
      ISSUE,
      TITLE,
      BODY,
      "test-user",
      // The mocked read carries no `updatedAt`, so the baseline records no
      // revision (Issue #5018).
      null,
    );
    assertEquals(snapshot.ok, true);

    const records: (string | undefined)[] = [];
    const worker = createMockDeps({ github: { runGhCommand: gh } });
    const production = await createProductionRunCoreDeps({
      repoDir: root,
      workDir: root,
      githubUser: "test-user",
      logger: createLogger({ write: () => {} }),
      config,
      workerDeps: worker,
      env: envFrom({ HOME: root }),
      workOnIssue: (ctx) => {
        records.push(ctx.intentRevalidation);
        return Promise.resolve({
          success: false,
          category: "quality_check" as const,
          phase: "completion",
          reason: "stubbed worker: no implementation run",
          timings: {},
        });
      },
    });
    try {
      const result = await production.deps.processIssue({
        repo: REPO,
        issueNumber: ISSUE,
        issueTitle: TITLE,
        milestoneTitle: "",
      });
      assert(result.ok, "processIssue must complete");
      assertEquals(records.length, 1, "workOnIssue must run exactly once");
      return records[0];
    } finally {
      production.cleanup();
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("run-core processIssue hands the agent a verified intent revalidation record (Issue #5690)", async () => {
  const record = await processAndCaptureRecord(fakeGh());
  assert(record !== undefined, "the record must reach workOnIssue");
  assertStringIncludes(record, "Intent revalidation: review");
  assertStringIncludes(record, `main@${HEAD_SHORT}`);
  assertStringIncludes(record, SUBJECT);
});

Deno.test("run-core processIssue hands the agent an unverified record when the issue read fails (Issue #5690)", async () => {
  const record = await processAndCaptureRecord(
    fakeGh(new Error("gh: Server Error (HTTP 500)")),
  );
  assert(record !== undefined, "the record must reach workOnIssue");
  assertStringIncludes(record, "Intent revalidation: unverified");
  assertStringIncludes(record, "HTTP 500");
});
