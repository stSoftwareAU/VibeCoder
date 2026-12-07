import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  adminRepairBlockerComment,
  parseAdminRepairBlocker,
  type RecordedAdminRepairBlocker,
  repairAdminOnlyFinding,
  RepoAdminBlockedError,
} from "../lib/admin_only_finding.ts";
import {
  hardenRepo,
  type RulesetSnapshot,
} from "../lib/repo_settings_harden.ts";

const REPO = "repair-tests/rulesets";
const BODY = "<!-- finding-id: BP-REPO-RULESET-NO-REVIEW -->";
const notFound = () => new Error("gh: Not Found (HTTP 404)");

/** REST shapes from GitHub's repository/organisation rules API documentation. */
function service(cache: string) {
  const ruleset: RulesetSnapshot = {
    id: 7,
    name: "Review Needed",
    target: "branch",
    enforcement: "active",
    source_type: "Repository",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
    bypass_actors: [{
      actor_type: "Integration",
      actor_id: 42,
      bypass_mode: "pull_request",
    }],
    rules: [
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: 0,
          require_code_owner_review: true,
          dismiss_stale_reviews_on_push: true,
          allowed_merge_methods: ["merge", "squash"],
        },
      },
      { type: "required_signatures" },
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "Quality" }] },
      },
    ],
  };
  const state = {
    ruleset,
    listed: true,
    inherited: false,
    detailError: undefined as Error | undefined,
    listError: undefined as Error | undefined,
    refuseWrite: undefined as Error | undefined,
    staleOnce: false,
    admin: true,
    verification404: false,
    reads: [] as string[],
    writes: [] as Array<{ endpoint: string; body: Record<string, unknown> }>,
  };
  const summary = () => ({
    id: state.ruleset.id,
    name: state.ruleset.name,
    target: "branch",
    source_type: state.inherited ? "Organization" : "Repository",
    source: state.inherited ? "repair-tests" : REPO,
  });
  const gh = async (args: string[]): Promise<string> => {
    if (args.includes(".default_branch")) return "main";
    const method = args.indexOf("--method");
    if (method >= 0) {
      const endpoint = args[method + 2]!;
      const body = JSON.parse(
        await Deno.readTextFile(args[args.indexOf("--input") + 1]!),
      );
      state.writes.push({ endpoint, body });
      if (state.refuseWrite) throw state.refuseWrite;
      if (
        state.inherited ||
        endpoint !== `repos/${REPO}/rulesets/${state.ruleset.id}`
      ) throw notFound();
      state.ruleset = { ...state.ruleset, ...body };
      if (state.verification404) state.detailError = notFound();
      return JSON.stringify(state.ruleset);
    }
    const endpoint = args[1]!;
    state.reads.push(endpoint);
    if (endpoint === `repos/${REPO}`) {
      return JSON.stringify({
        private: true,
        allow_merge_commit: true,
        permissions: { admin: state.admin, push: true },
      });
    }
    if (endpoint === `repos/${REPO}/actions/permissions/workflow`) {
      return JSON.stringify({
        default_workflow_permissions: "read",
        can_approve_pull_request_reviews: false,
      });
    }
    if (endpoint === `repos/${REPO}/actions/permissions`) {
      return JSON.stringify({
        allowed_actions: "selected",
        sha_pinning_required: true,
      });
    }
    if (endpoint === `repos/${REPO}/actions/permissions/selected-actions`) {
      return JSON.stringify({ patterns_allowed: [] });
    }
    if (endpoint === `repos/${REPO}/rulesets`) {
      if (state.listError) throw state.listError;
      return JSON.stringify(state.listed ? [summary()] : []);
    }
    if (endpoint === `repos/${REPO}/rules/branches/main`) {
      return JSON.stringify(
        state.ruleset.rules?.map((rule) => ({
          ...rule,
          ruleset_id: state.ruleset.id,
          ruleset_source_type: summary().source_type,
          ruleset_source: summary().source,
        })),
      );
    }
    if (endpoint === `repos/${REPO}/rulesets/${state.ruleset.id}`) {
      if (state.staleOnce) {
        state.staleOnce = false;
        state.ruleset = { ...state.ruleset, id: 8 };
        throw notFound();
      }
      if (state.detailError || state.inherited) {
        throw state.detailError ?? notFound();
      }
      return JSON.stringify({ ...state.ruleset, ...summary() });
    }
    if (
      endpoint === `orgs/repair-tests/rulesets/${state.ruleset.id}` &&
      state.inherited
    ) return JSON.stringify({ ...state.ruleset, ...summary() });
    throw notFound();
  };
  const repair = (knownBlockers: readonly RecordedAdminRepairBlocker[] = []) =>
    repairAdminOnlyFinding(REPO, BODY, {
      knownBlockers,
      harden: (repo, onlyKinds, apply) =>
        hardenRepo(repo, {
          onlyKinds,
          apply,
          ghCommandFn: gh,
          defaultBranchCachePath: cache,
        }),
      readGitHub: async (endpoint) => {
        try {
          return { ok: true, value: JSON.parse(await gh(["api", endpoint])) };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error : new Error(String(error)),
          };
        }
      },
    });
  return { state, repair };
}

async function withService(
  fn: (s: ReturnType<typeof service>) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  try {
    await fn(service(`${dir}/branch.json`));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("admin ruleset repair - an ambiguous detail 404 is a durable read blocker, not completion", async () => {
  await withService(async ({ state, repair }) => {
    state.detailError = notFound();
    const first = await repair();
    assert(!first.ok && first.error instanceof RepoAdminBlockedError);
    assertEquals(first.error.blocker.kind, "read-refused");
    assertStringIncludes(
      first.error.blocker.detail,
      `repos/${REPO}/rulesets/7`,
    );
    assertStringIncludes(first.error.blocker.detail, "HTTP 404");
    const saved = parseAdminRepairBlocker(
      adminRepairBlockerComment(first.error.blocker),
    );
    assert(saved);
    const again = await repair([saved]);
    assert(!again.ok && again.error instanceof RepoAdminBlockedError);
    assertEquals(again.error.unchanged, true);
    assertEquals(state.writes, []);
    state.detailError = undefined;
    const recovered = await repair([saved]);
    assert(recovered.ok, recovered.ok ? "" : recovered.error.message);
    assertEquals(
      state.ruleset.rules![0]!.parameters!.required_approving_review_count,
      1,
    );
    assertEquals(state.writes.length, 1);
  });
});

Deno.test("admin ruleset repair - inherited detail is diagnosed on the organisation path without a write", async () => {
  await withService(async ({ state, repair }) => {
    state.inherited = true;
    const result = await repair();
    assert(!result.ok && result.error instanceof RepoAdminBlockedError);
    assertEquals(result.error.blocker.kind, "ruleset-inherited");
    assertStringIncludes(
      result.error.blocker.detail,
      "orgs/repair-tests/rulesets/7",
    );
    assertEquals(state.writes, []);
    assertEquals(
      state.ruleset.rules![0]!.parameters!.required_approving_review_count,
      0,
    );
  });
});

Deno.test("admin ruleset repair - re-reads a stale reference before repairing the replacement", async () => {
  await withService(async ({ state, repair }) => {
    state.staleOnce = true;
    const original = structuredClone(state.ruleset);
    const result = await repair();
    assert(result.ok, result.ok ? "" : result.error.message);
    const expected = structuredClone(original);
    expected.id = 8;
    expected.rules![0]!.parameters!.required_approving_review_count = 1;
    assertEquals(state.ruleset, expected);
    assertEquals(state.writes.map((w) => w.endpoint), [
      `repos/${REPO}/rulesets/8`,
    ]);
  });
});

Deno.test("admin ruleset repair - list 403 and 404 remain unknown availability until a successful read", async () => {
  for (const error of [notFound(), new Error("gh: Forbidden (HTTP 403)")]) {
    await withService(async ({ state, repair }) => {
      state.listError = error;
      const result = await repair();
      assert(!result.ok && result.error instanceof RepoAdminBlockedError);
      assertEquals(result.error.blocker.kind, "read-refused");
      assertStringIncludes(result.error.blocker.detail, error.message);
      assertEquals(state.writes, []);
      state.listError = undefined;
      const recovered = await repair([result.error.blocker]);
      assert(recovered.ok, recovered.ok ? "" : recovered.error.message);
    });
  }
});
