/**
 * The worker as a GitHub App: its own login, and claims held through a
 * configured user because GitHub does not accept an App as an assignee
 * (Issue #5861). GitHub is a fake behind the real `spawnGh` chokepoint.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { authoriseDirectMerge } from "../commands/merge_if_checks_passed.ts";
import { checkClaimChurn, claimIssue } from "../lib/claim_issue.ts";
import { validateGitHubAppConfig } from "../lib/config_validator.ts";
import { loadConfig } from "../lib/config.ts";
import {
  _resetGhSpawnRunner,
  _setGhSpawnRunner,
  runGhOrThrow,
  spawnGh,
} from "../lib/gh_spawn.ts";
import {
  claimAssigneeFor,
  setAppWorkerIdentity,
} from "../lib/github_app_identity.ts";
import { releaseClaim, unassignerFromGhCommand } from "../lib/claim_release.ts";
import { checkRepoAvailability } from "../lib/repo_availability.ts";
import { recoverStuckIssue } from "../lib/stuck_recovery.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import type { WorkerConfig } from "../types.ts";
import { emptyEnv } from "./support/env_lookup.ts";
import {
  APP_ID,
  INSTALLATION_ID,
  keyFile,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

const REPO = "acme/widgets";
const BOT = "fleet-app[bot]";
const HOLDER = "fleet-claims";

interface FakeComment {
  id: number;
  body: string;
  created_at: string;
  author: string;
}

/** One issue on a GitHub that treats an App as GitHub does. */
class FakeGitHub {
  assignees: string[] = [];
  comments: FakeComment[] = [];
  calls: string[][] = [];
  /** Accept the assignment but do not store it. */
  dropAssignment = false;
  onAssigneeRead: () => Promise<void> = () => Promise.resolve();

  constructor(readonly author: string) {}

  install(): void {
    _setGhSpawnRunner(async (args) => {
      this.calls.push([...args]);
      try {
        return {
          code: 0,
          success: true,
          stdout: await this.answer([...args]),
          stderr: "",
        };
      } catch (error) {
        return {
          code: 1,
          success: false,
          stdout: "",
          stderr: (error as Error).message,
        };
      }
    });
  }

  private async answer(args: string[]): Promise<string> {
    const line = args.join(" ");
    const after = (flag: string) => args[args.indexOf(flag) + 1]!;
    if (line.startsWith("api user")) {
      throw new Error("HTTP 403: Resource not accessible by integration");
    }
    if (args.includes("--add-assignee")) {
      const login = after("--add-assignee");
      if (login.endsWith("[bot]")) throw new Error(`'${login}' not found`);
      if (!this.dropAssignment && !this.assignees.includes(login)) {
        this.assignees.push(login);
      }
      return "";
    }
    if (args.includes("--remove-assignee")) {
      this.unassign(after("--remove-assignee"));
      return "";
    }
    if (line.includes("DELETE") && line.includes("/assignees")) {
      for (const arg of args) {
        if (arg.startsWith("assignees[]=")) this.unassign(arg.slice(12));
      }
      return "";
    }
    if (line.includes("DELETE")) {
      const id = Number(args.at(-1)!.split("/").at(-1));
      this.comments = this.comments.filter((c) => c.id !== id);
      return "";
    }
    if (line.startsWith("issue comment")) {
      const id = this.comments.length + 1;
      this.comments.push({
        id,
        body: after("--body"),
        created_at: new Date(Date.now() + id).toISOString(),
        author: this.author,
      });
      return "";
    }
    if (line.includes("/comments")) {
      const own = /contains\("(CLAIM_LOCK:[^"]+)"\)/.exec(line)?.[1];
      if (own) {
        return String(
          this.comments.find((c) => c.body.includes(own))?.id ?? "",
        );
      }
      return JSON.stringify(this.comments);
    }
    if (line.includes("state,assignees")) {
      return JSON.stringify({
        state: "OPEN",
        assignees: this.assignees.map((login) => ({ login })),
      });
    }
    if (line.includes("--json assignees")) {
      const seen = JSON.stringify(this.assignees);
      await this.onAssigneeRead();
      return seen;
    }
    if (line.includes("--json state")) return "OPEN";
    if (line.includes("--json labels")) return JSON.stringify({ labels: [] });
    throw new Error(`unexpected gh call: ${line}`);
  }

  private unassign(login: string): void {
    this.assignees = this.assignees.filter((a) => a !== login);
  }
}

/** Run `body` as an App worker, or as a user when `holder` is undefined. */
async function withWorker(
  holder: string | undefined,
  body: (github: FakeGitHub) => Promise<void>,
): Promise<void> {
  const github = new FakeGitHub(holder === undefined ? HOLDER : BOT);
  github.install();
  if (holder !== undefined) {
    setAppWorkerIdentity({
      claimAssignee: holder,
      login: () => Promise.resolve(BOT),
    });
  }
  try {
    await body(github);
  } finally {
    setAppWorkerIdentity(undefined);
    _resetGhSpawnRunner();
  }
}

const claim = (
  workerId: string,
  githubUser = BOT,
  sleepFn: () => Promise<void> = () => Promise.resolve(),
) =>
  claimIssue({
    repo: REPO,
    issueNumber: 7,
    githubUser,
    workerId,
    hostname: workerId,
    sleepFn,
    ghCommandFn: runGhOrThrow,
    wasClosedThisRun: () => false,
  });

Deno.test("app identity - gh api user is answered with the App's login, which GitHub refuses to give (Issue #5861)", async () => {
  await withWorker(HOLDER, async (github) => {
    assertEquals(
      (await runGhOrThrow(["api", "user", "--jq", ".login"])).trim(),
      BOT,
    );
    assertEquals(JSON.parse(await runGhOrThrow(["api", "user"])).login, BOT);
    assertEquals(github.calls, [], "GitHub is not asked");
    // A caller that brings its own credential is not the App.
    assertEquals(
      (await spawnGh(["api", "user"], { env: { GH_TOKEN: "own" } })).success,
      false,
    );
  });
  await withWorker(undefined, async (github) => {
    assertEquals((await spawnGh(["api", "user"])).success, false);
    assertEquals(github.calls, [["api", "user"]], "unchanged without the App");
  });
});

Deno.test("app identity - an unresolved App login fails the call and is asked for again (Issue #5861)", async () => {
  await withWorker(undefined, async (github) => {
    let attempts = 0;
    setAppWorkerIdentity({
      claimAssignee: HOLDER,
      login: () =>
        ++attempts === 1
          ? Promise.reject(new Error("HTTP 503"))
          : Promise.resolve(BOT),
    });
    const failed = await spawnGh(["api", "user", "--jq", ".login"]);
    assertEquals([failed.success, failed.stdout], [false, ""]);
    assertStringIncludes(failed.stderr, "503");
    for (let i = 0; i < 2; i++) {
      assertEquals(
        (await runGhOrThrow(["api", "user", "--jq", ".login"])).trim(),
        BOT,
      );
    }
    assertEquals(attempts, 2, "a resolved login is kept");
    assertEquals(github.calls, []);
  });
});

Deno.test("app identity - gh's spellings of the App become its login, and no one else's do (Issue #5861)", async () => {
  await withWorker(HOLDER, async () => {
    const read = async (stdout: string) => {
      _setGhSpawnRunner(() =>
        Promise.resolve({ code: 0, success: true, stdout, stderr: "" })
      );
      return await runGhOrThrow(["issue", "view", "7", "--repo", REPO]);
    };
    assertEquals((await read("app/fleet-app\n")).trim(), BOT);
    assertEquals(
      await read('[{"author":{"is_bot":true,"login":"app/fleet-app"}}]'),
      `[{"author":{"is_bot":true,"login":"${BOT}"}}]`,
    );
    const comment = (login: string, viewerDidAuthor: boolean) => ({
      author: { login },
      body: 'quotes "login":"app/fleet-app"',
      viewerDidAuthor,
    });
    const comments = [
      comment("fleet-app", true),
      // A user may be called what the App is called.
      comment("fleet-app", false),
      comment("someone", true),
    ];
    assertEquals(
      JSON.parse(await read(JSON.stringify({ comments }))).comments,
      [comment(BOT, true), comments[1], comments[2]],
    );
    const other = '[{"author":{"is_bot":true,"login":"app/dependabot"}}]';
    assertEquals(await read(other), other);
  });
});

Deno.test("app claims - the configured user holds the claim from claim to release (Issue #5861)", async () => {
  await withWorker(HOLDER, async (github) => {
    const won = await claim("host-a");
    assert(won.ok && won.value.claimed, JSON.stringify(won));
    assertEquals(github.assignees, [HOLDER]);
    assertEquals(github.comments[0]!.author, BOT);

    const late = await claim("host-b");
    assert(late.ok && !late.value.claimed);
    assertEquals(late.value.reason, "already_assigned");

    await releaseClaim(unassignerFromGhCommand(runGhOrThrow), REPO, 7, BOT, {
      warn: (message) => {
        throw new Error(message);
      },
    });
    assertEquals(github.assignees, []);
  });
});

Deno.test("app claims - two hosts that both saw the issue free end with one run and its claim still held (Issue #5861)", async () => {
  await withWorker(HOLDER, async (github) => {
    let reads = 0;
    const bothRead = Promise.withResolvers<void>();
    github.onAssigneeRead = () => {
      if (++reads === 2) bothRead.resolve();
      return bothRead.promise;
    };
    const bothPosted = Promise.withResolvers<void>();
    const settle = () => {
      if (github.comments.length === 2) bothPosted.resolve();
      return bothPosted.promise;
    };
    const results = await Promise.all([
      claim("host-a", BOT, settle),
      claim("host-b", BOT, settle),
    ]);
    const claimed = results.map((r) => r.ok && r.value.claimed);
    assertEquals(claimed.filter(Boolean).length, 1, JSON.stringify(results));
    assertEquals(
      github.assignees,
      [HOLDER],
      "the loser must not remove the user the winner's claim depends on",
    );
    assertEquals(github.comments.length, 1);
  });
});

Deno.test("app claims - a claim GitHub did not record is not a claim (Issue #5861)", async () => {
  await withWorker(HOLDER, async (github) => {
    github.dropAssignment = true;
    const result = await claim("host-a");
    assert(result.ok && !result.value.claimed);
    assertEquals(result.value.reason, "not_assignable");
    assertStringIncludes(result.value.reasonDetail ?? "", HOLDER);
    assertEquals(github.comments, [], "the claim comment is withdrawn");
  });
  await withWorker("", async (github) => {
    const result = await claim("host-a");
    assert(result.ok && !result.value.claimed);
    assertStringIncludes(
      result.value.reasonDetail ?? "",
      "github_app_claim_assignee",
    );
    assertEquals(github.comments, []);
  });
});

Deno.test("app claims - without the App a claim is made and released as before (Issue #5861)", async () => {
  await withWorker(undefined, async (github) => {
    const won = await claim("host-a", HOLDER);
    assert(won.ok && won.value.claimed);
    assertEquals(github.assignees, [HOLDER]);
    const reads = github.calls.filter((c) => c.includes("assignees"));
    assertEquals(reads.length, 1, "no extra read");
    assertEquals(claimAssigneeFor(BOT), BOT);
    assertEquals(claimAssigneeFor(HOLDER), HOLDER);
  });
});

Deno.test("app claims - recovery, churn and availability recognise the App's claims (Issue #5861)", async () => {
  await withWorker(HOLDER, async (github) => {
    assertEquals(
      checkRepoAvailability(
        [{ number: 7, milestone: "", assignees: [HOLDER] }],
        BOT,
      ).hasAvailableWork,
      false,
    );

    github.assignees = [HOLDER];
    await withTempDir(async (dir) => {
      const recovered = await recoverStuckIssue(
        dir,
        REPO,
        7,
        BOT,
        1800,
        runGhOrThrow,
      );
      assert(recovered.ok, JSON.stringify(recovered));
    });
    assertEquals(github.assignees, []);

    const events = [20, 35, 50].map((minutes) => ({
      event: "unassigned",
      assignee: { login: HOLDER },
      created_at: new Date(Date.now() - minutes * 60_000).toISOString(),
    }));
    const churn = await checkClaimChurn({
      repo: REPO,
      issueNumber: 7,
      githubUser: BOT,
      threshold: 4,
      ghCommandFn: () => Promise.resolve(JSON.stringify(events)),
    });
    assert(churn.ok);
    assertEquals(churn.value.churnCount, 3);
  });
});

Deno.test("app identity - the App may merge its own pull request and no other App's (Issue #5861)", async () => {
  await withWorker(HOLDER, async () => {
    const authorise = async (author: string) => {
      _setGhSpawnRunner(() =>
        Promise.resolve({ code: 0, success: true, stdout: author, stderr: "" })
      );
      const result = await authoriseDirectMerge(
        REPO,
        9,
        { repos: [REPO], fleetPrAuthors: [] } as unknown as WorkerConfig,
        runGhOrThrow,
      );
      return result.ok;
    };
    assertEquals(await authorise("app/fleet-app\n"), true);
    assertEquals(await authorise("app/other-app\n"), false);
  });
});

Deno.test("app identity - worker startup turns it on only with github_app_required (Issue #5861)", async () => {
  await withTempDir(async (dir) => {
    const lib = new URL("../lib/", import.meta.url).href;
    const script = `${dir}/run.ts`;
    await Deno.writeTextFile(
      script,
      `
import { applyServiceAccountEnv } from "${lib}service_account_env.ts";
import { spawnGh } from "${lib}gh_spawn.ts";
import { claimAssigneeFor } from "${lib}github_app_identity.ts";
globalThis.fetch = (input) => Promise.resolve(
  String(input).endsWith("/app")
    ? Response.json({ slug: "fleet-app" })
    : new Response("{}", { status: 401 }));
applyServiceAccountEnv(JSON.parse(Deno.args[0]));
const user = await spawnGh(["api", "user", "--jq", ".login"]);
console.log("RESULT" + JSON.stringify([user.stdout.trim(), claimAssigneeFor("${BOT}")]));
`,
    );
    await writeExecutableScript(`${dir}/gh`, "#!/bin/sh\necho person\n");
    const run = async (config: unknown) => {
      const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", "--no-lock", script, JSON.stringify(config)],
        // Never the host's staged login, which a managed apply deletes.
        env: {
          PATH: `${dir}:${Deno.env.get("PATH")}`,
          HOME: dir,
          VIBE_IMAGE_AGENT_PROVIDERS: "",
          GH_CONFIG_DIR: `${dir}/no-gh`,
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      const line = new TextDecoder().decode(out.stdout).split("\n")
        .find((l) => l.startsWith("RESULT"));
      assert(line, new TextDecoder().decode(out.stderr));
      return JSON.parse(line.slice(6));
    };
    const requiredGithubApp = {
      appId: APP_ID,
      installationId: INSTALLATION_ID,
      privateKeyPath: await keyFile(dir),
      claimAssignee: HOLDER,
    };
    assertEquals(await run({ requiredGithubApp }), [BOT, HOLDER]);
    assertEquals(await run({}), ["person", BOT]);
  });
});

Deno.test("app claims - the holder is loaded only with the opt-in and must be a fleet account (Issue #5861)", async () => {
  await withTempDir(async (dir) => {
    const path = `${dir}/config.json`;
    const load = async (file: Record<string, unknown>) => {
      await Deno.writeTextFile(path, JSON.stringify(file));
      return (await loadConfig(path, { env: emptyEnv })).requiredGithubApp;
    };
    const file = { github_app_claim_assignee: HOLDER };
    assertEquals(await load(file), undefined);
    assertEquals(
      (await load({ ...file, github_app_required: true }))?.claimAssignee,
      HOLDER,
    );
  });
  const errors = (extra: Record<string, unknown>) =>
    validateGitHubAppConfig({
      github_app_id: "1",
      github_app_installation_id: "2",
      github_app_private_key_path: "/nonexistent.pem",
      github_app_required: true,
      ...extra,
    }).errors;
  assertStringIncludes(errors({}).join(), "github_app_claim_assignee");
  assertStringIncludes(
    errors({ github_app_claim_assignee: HOLDER }).join(),
    "service_accounts",
  );
  assertStringIncludes(
    errors({
      github_app_claim_assignee: BOT,
      service_accounts: [BOT],
    }).join(),
    "user account",
  );
  assertEquals(
    errors({
      github_app_claim_assignee: HOLDER,
      service_accounts: [BOT, HOLDER.toUpperCase()],
    }),
    [],
  );
  assertEquals(errors({ github_app_required: false }), []);
});
