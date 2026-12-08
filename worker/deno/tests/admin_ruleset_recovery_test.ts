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
  readRulesetSummaries,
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
    overlay: null as RulesetSnapshot | null,
    leadingRulesets: [] as RulesetSnapshot[],
    listed: true,
    inherited: false,
    repoServesInherited: false,
    orgError: undefined as Error | undefined,
    roleError: undefined as Error | undefined,
    branchEmpty: false,
    detailError: undefined as Error | undefined,
    listError: undefined as Error | undefined,
    branchRulesError: undefined as Error | undefined,
    refuseWrite: undefined as Error | undefined,
    staleOnce: false,
    admin: true,
    verification404: false,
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
      if (state.refuseWrite) throw state.refuseWrite;
      if (
        args[method + 1] === "POST" && endpoint === `repos/${REPO}/rulesets`
      ) {
        const created = {
          ...body,
          id: 8,
          source_type: "Repository",
        } as RulesetSnapshot;
        if (state.listed) state.overlay = created;
        else {
          state.ruleset = created;
          state.listed = true;
          state.branchEmpty = false;
        }
      } else if (
        args[method + 1] === "PUT" && state.overlay &&
        endpoint === `repos/${REPO}/rulesets/${state.overlay.id}`
      ) {
        state.overlay = { ...state.overlay, ...body };
      } else {
        if (
          state.inherited || args[method + 1] !== "PUT" ||
          endpoint !== `repos/${REPO}/rulesets/${state.ruleset.id}`
        ) throw notFound();
        state.ruleset = { ...state.ruleset, ...body };
      }
      if (state.verification404) state.detailError = notFound();
      return JSON.stringify(state.ruleset);
    }
    const endpoint = args[1]!;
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
    const [path, query] = endpoint.split("?");
    const pagination = new URLSearchParams(query);
    const page = Number(pagination.get("page") ?? 1);
    const pageSize = Number(pagination.get("per_page") ?? 30);
    const paginate = <T>(values: T[]) =>
      values.slice((page - 1) * pageSize, page * pageSize);
    if (path === `repos/${REPO}/rulesets`) {
      if (state.listError) throw state.listError;
      return JSON.stringify(paginate([
        ...state.leadingRulesets,
        ...(state.listed ? [summary()] : []),
        ...(state.overlay
          ? [{
            id: state.overlay.id,
            name: state.overlay.name,
            target: "branch",
            source_type: "Repository",
            source: REPO,
          }]
          : []),
      ]));
    }
    if (path === `repos/${REPO}/rules/branches/main`) {
      if (state.branchRulesError) throw state.branchRulesError;
      return JSON.stringify(
        paginate([
          ...state.leadingRulesets.flatMap((ruleset) =>
            (ruleset.rules ?? []).map((rule) => ({
              ...rule,
              ruleset_id: ruleset.id,
              ruleset_source_type: "Repository",
              ruleset_source: REPO,
            }))
          ),
          ...(state.branchEmpty ? [] : state.ruleset.rules?.map((rule) => ({
            ...rule,
            ruleset_id: state.ruleset.id,
            ruleset_source_type: summary().source_type,
            ruleset_source: summary().source,
          })) ?? []),
          ...(state.overlay?.rules?.map((rule) => ({
            ...rule,
            ruleset_id: state.overlay!.id,
            ruleset_source_type: "Repository",
            ruleset_source: REPO,
          })) ?? []),
        ]),
      );
    }
    const leading = state.leadingRulesets.find((ruleset) =>
      endpoint === `repos/${REPO}/rulesets/${ruleset.id}`
    );
    if (leading) return JSON.stringify(leading);
    if (
      state.overlay && endpoint === `repos/${REPO}/rulesets/${state.overlay.id}`
    ) return JSON.stringify({ ...state.overlay, source: REPO });
    if (endpoint === `repos/${REPO}/rulesets/${state.ruleset.id}`) {
      if (state.staleOnce) {
        state.staleOnce = false;
        state.ruleset = { ...state.ruleset, id: 8 };
        throw notFound();
      }
      if (
        state.detailError || (state.inherited && !state.repoServesInherited)
      ) {
        throw state.detailError ?? notFound();
      }
      return JSON.stringify({ ...state.ruleset, ...summary() });
    }
    if (
      endpoint === `orgs/repair-tests/rulesets/${state.ruleset.id}` &&
      state.inherited
    ) {
      if (state.orgError) throw state.orgError;
      return JSON.stringify({ ...state.ruleset, ...summary() });
    }
    if (endpoint === `repos/${REPO}/topics`) {
      return JSON.stringify({ names: [] });
    }
    if (endpoint === `repos/${REPO}/commits?sha=main&per_page=20`) {
      return JSON.stringify([{
        sha: "a".repeat(40),
        commit: { message: "Fix parser (#12)" },
      }]);
    }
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
          if (endpoint === `repos/${REPO}` && state.roleError) {
            throw state.roleError;
          }
          return { ok: true, value: JSON.parse(await gh(["api", endpoint])) };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error : new Error(String(error)),
          };
        }
      },
    });
  return { state, repair, gh, cache };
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
    const original = structuredClone(state.ruleset);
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
    assertEquals(state.ruleset, original);
    assertEquals(state.overlay, null);
    state.detailError = undefined;
    const recovered = await repair([saved]);
    assert(recovered.ok, recovered.ok ? "" : recovered.error.message);
    assertEquals(
      state.ruleset.rules![0]!.parameters!.required_approving_review_count,
      1,
    );
  });
});

Deno.test("admin ruleset repair - an authorised repository rule supplements inherited protection without editing it", async () => {
  await withService(async ({ state, repair }) => {
    state.inherited = true;
    const original = structuredClone(state.ruleset);
    const result = await repair();
    assert(result.ok, result.ok ? "" : result.error.message);
    assertStringIncludes(result.value, "Verified");
    assertEquals(state.ruleset, original);
    assertEquals(
      state.overlay?.rules?.[0]?.parameters?.required_approving_review_count,
      1,
    );
  });
});

Deno.test("admin ruleset repair - a repository read of an inherited ruleset supplements it when the organisation read is refused", async () => {
  await withService(async ({ state, repair }) => {
    state.inherited = true;
    state.repoServesInherited = true;
    state.orgError = new Error("gh: Forbidden (HTTP 403)");
    const original = structuredClone(state.ruleset);
    const result = await repair();
    assert(result.ok, result.ok ? "" : result.error.message);
    assertStringIncludes(result.value, "Verified");
    assertEquals(state.ruleset, original);
    assertEquals(
      state.overlay?.rules?.[0]?.parameters?.required_approving_review_count,
      1,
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
  });
});

Deno.test("admin ruleset repair - list 403 and 404 remain unknown availability until a successful read", async () => {
  for (const error of [notFound(), new Error("gh: Forbidden (HTTP 403)")]) {
    await withService(async ({ state, repair }) => {
      const original = structuredClone(state.ruleset);
      state.listError = error;
      const result = await repair();
      assert(!result.ok && result.error instanceof RepoAdminBlockedError);
      assertEquals(result.error.blocker.kind, "read-refused");
      assertStringIncludes(result.error.blocker.detail, error.message);
      assertEquals(state.ruleset, original);
      assertEquals(state.overlay, null);
      state.listError = undefined;
      const recovered = await repair([result.error.blocker]);
      assert(recovered.ok, recovered.ok ? "" : recovered.error.message);
    });
  }
});

Deno.test("admin ruleset repair - unavailable organisation settings stay blocked and a corrected inherited policy is observed", async () => {
  await withService(async ({ state, repair }) => {
    const original = structuredClone(state.ruleset);
    state.inherited = true;
    state.orgError = new Error("gh: Forbidden (HTTP 403)");
    const blocked = await repair();
    assert(!blocked.ok && blocked.error instanceof RepoAdminBlockedError);
    assertEquals(blocked.error.blocker.kind, "ruleset-inherited");
    assertStringIncludes(
      blocked.error.blocker.detail,
      "GET orgs/repair-tests/rulesets/7",
    );
    assertStringIncludes(blocked.error.blocker.detail, "HTTP 403");
    assertEquals(state.ruleset, original);
    assertEquals(state.overlay, null);
    state.orgError = undefined;
    state.ruleset.rules![0]!.parameters!.required_approving_review_count = 2;
    original.rules![0]!.parameters!.required_approving_review_count = 2;
    const corrected = await repair([blocked.error.blocker]);
    assert(corrected.ok, corrected.ok ? "" : corrected.error.message);
    assertStringIncludes(corrected.value, "already holds");
    assertEquals(state.ruleset, original);
    assertEquals(state.overlay, null);
    assertEquals(
      state.ruleset.rules![0]!.parameters!.required_approving_review_count,
      2,
    );
  });
});

Deno.test("admin ruleset repair - a missing ruleset is created only on an observed PR-only branch and verified", async () => {
  await withService(async ({ state, repair }) => {
    state.listed = false;
    state.branchEmpty = true;
    const result = await repair();
    assert(result.ok, result.ok ? "" : result.error.message);
    assertStringIncludes(result.value, "Verified");
    assertEquals(
      state.ruleset.rules![0]!.parameters!.required_approving_review_count,
      1,
    );
    assertEquals(state.ruleset.enforcement, "active");
  });
});

Deno.test("admin ruleset repair - revoked permissions block without a write and restored permissions recover", async () => {
  await withService(async ({ state, repair }) => {
    const original = structuredClone(state.ruleset);
    state.admin = false;
    const result = await repair();
    assert(!result.ok && result.error instanceof RepoAdminBlockedError);
    assertEquals(result.error.blocker.kind, "token-lacks-admin");
    assertEquals(state.ruleset, original);
    assertEquals(state.overlay, null);
    const saved = parseAdminRepairBlocker(
      adminRepairBlockerComment(result.error.blocker),
    );
    assert(saved);
    const unchanged = await repair([saved]);
    assert(!unchanged.ok && unchanged.error instanceof RepoAdminBlockedError);
    assertEquals(unchanged.error.unchanged, true);
    state.admin = true;
    const recovered = await repair([saved]);
    assert(recovered.ok, recovered.ok ? "" : recovered.error.message);
    assertEquals(
      state.ruleset.rules![0]!.parameters!.required_approving_review_count,
      1,
    );
  });
});

Deno.test("admin ruleset repair - a refused write keeps the failed PUT and an unreadable verification never completes", async () => {
  for (const mode of ["403", "404", "verification"] as const) {
    await withService(async ({ state, repair }) => {
      state.verification404 = mode === "verification";
      state.refuseWrite = mode === "verification"
        ? undefined
        : new Error(`gh: Not Found (HTTP ${mode})`);
      const result = await repair();
      assert(!result.ok && result.error instanceof RepoAdminBlockedError);
      assertEquals(
        result.error.blocker.kind,
        mode === "verification" ? "read-refused" : "write-refused",
      );
      assertStringIncludes(
        result.error.blocker.detail,
        `${mode === "verification" ? "GET" : "PUT"} repos/${REPO}/rulesets/7`,
      );
      assertStringIncludes(
        result.error.blocker.detail,
        `HTTP ${mode === "verification" ? "404" : mode}`,
      );
      assertEquals(
        state.ruleset.rules![0]!.parameters!.required_approving_review_count,
        mode === "verification" ? 1 : 0,
      );
    });
  }
});

Deno.test("admin ruleset repair - planning recognises explicit plan support evidence instead of guessing from 403", async () => {
  await withService(async ({ state, repair }) => {
    const original = structuredClone(state.ruleset);
    // Observed gh output pinned in ruleset_failure_test.ts.
    state.listError = new Error(
      "HTTP 403: Upgrade to GitHub Pro or make this repository public to enable this feature.",
    );
    const result = await repair();
    assert(!result.ok && result.error instanceof RepoAdminBlockedError);
    assertEquals(result.error.blocker.kind, "rulesets-unsupported");
    assertStringIncludes(result.error.blocker.detail, "Upgrade to GitHub Pro");
    assertEquals(state.ruleset, original);
    assertEquals(state.overlay, null);
    state.listError = undefined;
    const allowed = await repair([result.error.blocker]);
    assert(allowed.ok, allowed.ok ? "" : allowed.error.message);
    assertEquals(
      state.ruleset.rules![0]!.parameters!.required_approving_review_count,
      1,
    );
  });
});

Deno.test("hardenRepo - a stale reference is refreshed within one apply pass", async () => {
  await withService(async ({ state, gh, cache }) => {
    state.staleOnce = true;
    const result = await hardenRepo(REPO, {
      apply: true,
      onlyKinds: ["default-branch-approval"],
      ghCommandFn: gh,
      defaultBranchCachePath: cache,
    });
    assertEquals(result.results.map((r) => r.status), ["applied"]);
    assertEquals(
      state.ruleset.rules![0]!.parameters!.required_approving_review_count,
      1,
    );
  });
});

Deno.test("admin ruleset repair - a role read refusal is repository state while a local read fault remains a worker fault", async () => {
  for (const code of [403, 404]) {
    await withService(async ({ state, repair }) => {
      const original = structuredClone(state.ruleset);
      state.roleError = new Error(`gh: Resource not accessible (HTTP ${code})`);
      const refused = await repair();
      assert(!refused.ok && refused.error instanceof RepoAdminBlockedError);
      assertEquals(refused.error.blocker.kind, "read-refused");
      assertStringIncludes(refused.error.message, `HTTP ${code}`);
      assertEquals(state.ruleset, original);
      assertEquals(state.overlay, null);
      const again = await repair([refused.error.blocker]);
      assert(!again.ok && again.error instanceof RepoAdminBlockedError);
      assertEquals(again.error.unchanged, true);
      state.roleError = undefined;
      const recovered = await repair([refused.error.blocker]);
      assert(recovered.ok, recovered.ok ? "" : recovered.error.message);
      assertEquals(
        state.ruleset.rules![0]!.parameters!.required_approving_review_count,
        1,
      );
    });
  }
  await withService(async ({ state, repair }) => {
    const original = structuredClone(state.ruleset);
    state.roleError = new Error("malformed permissions response");
    const fault = await repair();
    assert(!fault.ok);
    assertEquals(fault.error instanceof RepoAdminBlockedError, false);
    assertStringIncludes(fault.error.message, "malformed permissions response");
    assertEquals(state.ruleset, original);
    assertEquals(state.overlay, null);
  });
});

Deno.test("ruleset diagnosis - complete pagination distinguishes an absent id from an unreadable later page", async () => {
  const first = Array.from(
    { length: 30 },
    (_, i) => ({ id: i + 1, source_type: "Repository" }),
  );
  const final = { id: 31, source_type: "Organization", source: "repair-tests" };
  const pageTwo = `repos/${REPO}/rulesets?per_page=30&page=2`;
  const found = await readRulesetSummaries(
    REPO,
    async (endpoint) => ({
      ok: true,
      value: endpoint === pageTwo ? [final] : first,
    }),
  );
  assert(found.ok);
  assertEquals(found.value.length, 31);
  assertEquals(found.value[30], final);
  const refused = await readRulesetSummaries(
    REPO,
    async (endpoint) =>
      endpoint === pageTwo
        ? { ok: false, error: new Error("HTTP 403: Resource not accessible") }
        : { ok: true, value: first },
  );
  assert(!refused.ok);
  assertEquals(refused.endpoint, pageTwo);
  assertStringIncludes(
    refused.error.message,
    "HTTP 403: Resource not accessible",
  );
});

Deno.test("ruleset diagnosis - malformed and capped lists cannot establish absence", async () => {
  for (const value of [null, {}, [null], [{ id: 0 }], [{ id: 1.5 }]]) {
    const result = await readRulesetSummaries(
      REPO,
      () => Promise.resolve({ ok: true, value }),
    );
    assert(!result.ok);
    assertEquals(result.endpoint, `repos/${REPO}/rulesets`);
    assertStringIncludes(
      result.error.message,
      "expected a rulesets array with positive ids",
    );
  }
  const capped = await readRulesetSummaries(
    REPO,
    () =>
      Promise.resolve({
        ok: true,
        value: Array.from({ length: 30 }, (_, i) => ({ id: i + 1 })),
      }),
  );
  assert(!capped.ok);
  assertEquals(capped.endpoint, `repos/${REPO}/rulesets?per_page=30&page=20`);
  assertStringIncludes(
    capped.error.message,
    "exceeded 20 pages; list is incomplete",
  );
  const empty = await readRulesetSummaries(
    REPO,
    () => Promise.resolve({ ok: true, value: [] }),
  );
  assertEquals(empty, { ok: true, value: [] });
});

Deno.test("hardenRepo - an unrelated setting does not hide ruleset server faults or malformed detail", async () => {
  for (const malformed of [false, true]) {
    await withService(async ({ state, gh, cache }) => {
      const original = structuredClone(state.ruleset);
      state.detailError = malformed
        ? undefined
        : new Error("HTTP 500: ruleset service unavailable");
      const read = (args: string[]) =>
        malformed && args[1] === `repos/${REPO}/rulesets/7`
          ? Promise.resolve(JSON.stringify({ id: 7 }))
          : gh(args);
      const options = {
        apply: false,
        onlyKinds: ["workflow-token"] as const,
        ghCommandFn: read,
        defaultBranchCachePath: cache,
      };
      const result = await hardenRepo(REPO, options);
      const failures = result.results.filter((r) => r.status === "failed");
      assertEquals(failures.length, 1);
      assertEquals(failures[0]!.request, {
        method: "GET",
        endpoint: `repos/${REPO}/rulesets/7`,
      });
      assertStringIncludes(
        failures[0]!.detail!,
        malformed
          ? "malformed ruleset detail"
          : "HTTP 500: ruleset service unavailable",
      );
      state.detailError = undefined;
      const healthy = await hardenRepo(REPO, { ...options, ghCommandFn: gh });
      assertEquals(healthy.results, []);
      assert(healthy.verifiedFindings?.includes("BP-REPO-DEFAULT-TOKEN-WRITE"));
      assertEquals(state.ruleset, original);
      assertEquals(state.overlay, null);
    });
  }
});

Deno.test("hardenRepo - the setup-wide pass treats a ruleset 404 as an absent surface (Issue #2626)", async () => {
  for (const surface of ["list", "detail", "branch"] as const) {
    await withService(async ({ state, gh, cache }) => {
      // Code-owner review off, so no step that reads only the branch rules
      // is planned: any ruleset write here would come from the absent surface.
      state.ruleset.rules![0]!.parameters!.require_code_owner_review = false;
      const original = structuredClone(state.ruleset);
      if (surface === "list") state.listError = notFound();
      if (surface === "detail") state.detailError = notFound();
      if (surface === "branch") state.branchRulesError = notFound();
      const writes: string[] = [];
      const record = (args: string[]) => {
        const method = args.indexOf("--method");
        if (method >= 0) writes.push(args[method + 2]!);
        return gh(args);
      };
      const result = await hardenRepo(REPO, {
        apply: true,
        ghCommandFn: record,
        defaultBranchCachePath: cache,
      });
      const rules = (endpoint = "") =>
        endpoint.startsWith(`repos/${REPO}/rulesets`) ||
        endpoint.startsWith(`repos/${REPO}/rules/`);
      const rulesetFailures = result.results.filter((r) =>
        r.status === "failed" && rules(r.request?.endpoint)
      );
      assertEquals(rulesetFailures, [], surface);
      assertEquals(writes.filter((w) => rules(w)), [], surface);
      assertEquals(state.ruleset, original);
      assertEquals(state.overlay, null);
    });
  }
});

Deno.test("admin ruleset repair - inherited protection stays intact when repository creation is refused", async () => {
  await withService(async ({ state, repair }) => {
    state.inherited = true;
    state.refuseWrite = new Error(
      "HTTP 403: Resource not accessible by integration",
    );
    const original = structuredClone(state.ruleset);
    const refused = await repair();
    assert(!refused.ok && refused.error instanceof RepoAdminBlockedError);
    assertEquals(refused.error.blocker.kind, "write-refused");
    assertStringIncludes(refused.error.message, `POST repos/${REPO}/rulesets`);
    assertStringIncludes(
      refused.error.message,
      "HTTP 403: Resource not accessible by integration",
    );
    assertEquals(state.overlay, null);
    assertEquals(state.ruleset, original);
    state.refuseWrite = undefined;
    const repaired = await repair();
    assert(repaired.ok, repaired.ok ? "" : repaired.error.message);
    assertEquals(
      state.overlay?.rules?.[0]?.parameters?.required_approving_review_count,
      1,
    );
    assertEquals(state.ruleset, original);
  });
});

Deno.test("admin ruleset repair - an approval on a later branch-rules page completes without changing protection", async () => {
  await withService(async ({ state, repair }) => {
    state.leadingRulesets = Array.from({ length: 30 }, (_, i) => ({
      id: 100 + i,
      source_type: "Repository",
      target: "branch",
      rules: [{ type: "required_signatures" }],
    }));
    state.ruleset.rules![0]!.parameters!.required_approving_review_count = 3;
    state.admin = false;
    const original = structuredClone(state.ruleset);
    const result = await repair();
    assert(result.ok, result.ok ? "" : result.error.message);
    assertStringIncludes(result.value, "already holds");
    assertEquals(state.ruleset, original);
    assertEquals(state.overlay, null);
  });
});

Deno.test("admin ruleset repair - incomplete branch-rule pages cannot justify a write or completion", async () => {
  for (const mode of ["403", "404", "malformed", "capped"] as const) {
    await withService(async ({ state, gh, cache }) => {
      state.leadingRulesets = Array.from({ length: 30 }, (_, i) => ({
        id: 100 + i,
        source_type: "Repository",
        target: "branch",
        rules: [{ type: "required_signatures" }],
      }));
      const original = structuredClone(state.ruleset);
      const path = `repos/${REPO}/rules/branches/main`;
      const outcome = await hardenRepo(REPO, {
        apply: true,
        onlyKinds: ["default-branch-approval"],
        defaultBranchCachePath: cache,
        ghCommandFn: (args) => {
          if (mode === "capped" && args[1]?.startsWith(path)) {
            return Promise.resolve(JSON.stringify(
              Array.from(
                { length: 30 },
                () => ({ type: "required_signatures" }),
              ),
            ));
          }
          if (args[1] === `${path}?per_page=30&page=2`) {
            if (mode === "malformed") return Promise.resolve("[{}]");
            throw new Error(`gh: refused branch rules (HTTP ${mode})`);
          }
          return gh(args);
        },
      });
      assertEquals(state.overlay, null);
      assertEquals(state.ruleset, original);
      const failed = outcome.results.filter((r) => r.status === "failed");
      assertEquals(failed.map((r) => r.request), [{
        method: "GET",
        endpoint: `${path}?per_page=30&page=${mode === "capped" ? 20 : 2}`,
      }]);
      assertStringIncludes(
        failed[0]!.detail!,
        mode === "capped"
          ? "exceeded 20 pages; list is incomplete"
          : mode === "malformed"
          ? "expected a branch rules array with rule types"
          : `HTTP ${mode}`,
      );
      assertEquals(
        outcome.verifiedFindings?.includes("BP-REPO-RULESET-NO-REVIEW"),
        false,
      );
    });
  }
});
