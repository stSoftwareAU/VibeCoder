/**
 * On a managed host the review runner's git uses only the reviewer App token
 * (Issue #6566). `gate.ts` and `post.ts` run as subprocesses under the
 * `--allow-*` flags their launchers give them, against a fake `gh`, a real git
 * behind a recording wrapper, and a host git config that holds its own GitHub
 * credential helper and auth header.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  BRANCH_FILES,
  DELIVERED_FILES,
  makeTrialOrigin,
  type TrialOrigin,
} from "./support/review_trial_origin.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";

const APP_TOKEN = "ghs_synthetic-reviewer-token";
const AMBIENT = "ambient-synthetic-token";
const HEAD_REF = "dependabot/npm_and_yarn/x";

type Script = "gate.ts" | "post.ts";

const SKILL = new URL(
  "../../../.claude/skills/review-fleet-prs/",
  import.meta.url,
);
/** The file whose command starts each script. */
const LAUNCHER: Record<Script, URL> = {
  "gate.ts": new URL("scripts/run.sh", SKILL),
  "post.ts": new URL("SKILL.md", SKILL),
};
const LAUNCH_LINE: Record<Script, RegExp> = {
  "gate.ts": /deno run((?:[\s\\]+--allow-[^\s\\]+)+)[\s\\]+gate\.ts/,
  "post.ts": /deno run((?:[\s\\]+--allow-[^\s\\]+)+)[\s\\]+post\.ts/,
};

async function launchPermissions(script: Script): Promise<string[]> {
  const line = LAUNCH_LINE[script].exec(
    await Deno.readTextFile(LAUNCHER[script]),
  );
  assert(line, `no deno run line for ${script}`);
  return line[1]!.split(/[\s\\]+/).filter((flag) => flag !== "");
}

/**
 * A fake `gh`: answers the calls a Dependabot PR behind its base draws from
 * the gate and the poster, and logs each. `repo clone` clones the local origin
 * after recording what git would authenticate with in that environment.
 */
const fakeGh = (
  dir: string,
  origin: TrialOrigin,
) =>
  `#!/usr/bin/env -S ${Deno.execPath()} run --allow-all --no-config
const args = Deno.args;
const joined = args.join(" ");
const head = ${JSON.stringify(origin.tips.feature)};
if (args[0] === "auth") {
  if (args[2] === "get") {
    console.log("username=x-access-token\\npassword=" + Deno.env.get("GH_TOKEN"));
  }
  Deno.exit(0);
}
await Deno.writeTextFile("${dir}/calls", joined + "\\n", { append: true });
const out = (value) => console.log(JSON.stringify(value));
const run = async (cmd, a) => {
  const status = await new Deno.Command(cmd, { args: a }).spawn().status;
  if (!status.success) Deno.exit(1);
};
if (args[0] === "repo" && args[1] === "clone") {
  await run("${dir}/probe", ["clone"]);
  await run("git", ["clone", "--no-checkout", "--quiet", "${origin.bare}", args[3]]);
} else if (args[1] === "graphql") {
  out({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
    number: 30, title: "chore: bump x", url: "https://github.com/o/r/pull/30",
    isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "BEHIND",
    autoMergeRequest: { enabledAt: "t" }, headRefOid: head, baseRefName: "Develop",
    repository: { nameWithOwner: "o/r", defaultBranchRef: { name: "Develop" },
      autoMergeAllowed: true, squashMergeAllowed: true, mergeCommitAllowed: true },
    author: { login: "app/dependabot" },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" },
      checkSuites: { nodes: [] } } }] },
    reviews: { nodes: [{ author: { login: "nleck" }, state: "APPROVED", body: "",
      commit: { oid: head } }] },
  }] } } });
} else if (args[0] === "pr" && args[1] === "view") {
  out({ state: "OPEN", isDraft: false, baseRefName: "Develop",
    headRefName: "${HEAD_REF}", headRefOid: head, autoMergeRequest: {},
    reviewDecision: "APPROVED", mergeable: "MERGEABLE",
    mergeStateStatus: "BEHIND" });
} else if (args[1]?.includes("/rules/branches/")) {
  out([[]]);
} else if (args[1]?.includes("/branches/")) {
  out({ protection: null, commit: { sha: "${origin.baseTip}" } });
} else if (args[1]?.includes("/compare/")) {
  out(args[1].includes("/compare/" + head + "...")
    ? ${JSON.stringify(DELIVERED_FILES)}
    : ${JSON.stringify(BRANCH_FILES.feature)});
} else if (args[1]?.includes("/contents/INTENT.md")) {
  console.error("gh: Not Found (HTTP 404)");
  Deno.exit(1);
} else if (args[1]?.includes("/files") || args[1]?.includes("/comments")) {
  out([]);
} else {
  out({});
}
`;

/** Records the login and auth header git would send to GitHub right now. */
const probe = (dir: string, git: string) =>
  `#!/bin/sh
login=$(printf 'protocol=https\\nhost=github.com\\n\\n' | ${git} credential fill | grep '^password=')
header=$(${git} config --get-urlmatch http.extraheader https://github.com/o/r)
echo "$1 $login header=$header" >>"${dir}/probe.log"
`;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  /** Every `gh` call, one per line. */
  calls: string;
  /** What `clone` and `fetch` would have authenticated with. */
  probes: string[];
  /** True when the host's own credential helper ran. */
  ambientRan: boolean;
}

async function realGit(): Promise<string> {
  const out = await new Deno.Command("sh", {
    args: ["-c", "command -v git"],
    stdout: "piped",
  }).output();
  return new TextDecoder().decode(out.stdout).trim();
}

async function denoCacheDir(): Promise<string> {
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json"],
    stdout: "piped",
  }).output();
  return JSON.parse(new TextDecoder().decode(out.stdout)).denoDir;
}

async function drive(
  script: Script,
  host: {
    managed: boolean;
    token?: string;
    netrc?: string;
    /** Written as the config file, in place of the one built from `managed`. */
    config?: string;
  },
): Promise<Run> {
  const dir = await Deno.makeTempDir({ prefix: "managed-git-6566-" });
  const origin = await makeTrialOrigin("Develop", {
    feature: HEAD_REF,
    stale: "dependabot/npm_and_yarn/y",
    conflict: "dependabot/npm_and_yarn/z",
  }, { repo: "o/r" });
  try {
    const git = await realGit();
    await Deno.mkdir(`${dir}/bin`);
    await Deno.mkdir(`${dir}/gh-config`);
    await writeExecutableScript(`${dir}/bin/gh`, fakeGh(dir, origin));
    await writeExecutableScript(`${dir}/probe`, probe(dir, git));
    await writeExecutableScript(
      `${dir}/bin/git`,
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = fetch ] && "${dir}/probe" fetch; done\n` +
        `exec ${git} "$@"\n`,
    );
    await Deno.writeTextFile(
      `${dir}/.gitconfig`,
      `[credential]\n\thelper = "!f() { echo ran >>${dir}/ambient; ` +
        `echo username=ambient; echo password=${AMBIENT}; }; f"\n` +
        `[http "https://github.com/"]\n\textraheader = X-Ambient: ${AMBIENT}\n`,
    );
    await Deno.writeTextFile(
      `${dir}/config.json`,
      host.config ?? JSON.stringify({
        repos: ["o/r"],
        service_accounts: ["nleck"],
        ...(host.managed ? { github_app_required: true } : {}),
      }),
    );
    if (host.netrc !== undefined) {
      await Deno.writeTextFile(`${dir}/.netrc`, host.netrc);
    }
    const input = `${dir}/input.json`;
    await Deno.writeTextFile(
      input,
      JSON.stringify({
        pr: {
          repo: "o/r",
          number: 30,
          title: "chore: bump x",
          url: "https://github.com/o/r/pull/30",
          headSha: origin.tips.feature,
          baseRef: "Develop",
          kind: "dependabot",
          testChanges: { removed: [], edited: [] },
          checklistState: { problem: null, expected: [] },
          previousFindings: [],
        },
        review: {
          summary: "Looks right.",
          findings: [],
          testChanges: "none",
          testChangeNotes: [],
        },
      }),
    );
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-prompt",
        "--frozen",
        `--config=${new URL("../deno.json", import.meta.url).pathname}`,
        `--lock=${new URL("../deno.lock", import.meta.url).pathname}`,
        ...await launchPermissions(script),
        new URL(`scripts/${script}`, SKILL).pathname,
        `--config=${dir}/config.json`,
        `--state-dir=${dir}/state`,
        "--reviewer=nleck",
        ...(script === "gate.ts" ? ["--repo=o/r"] : [`--input=${input}`]),
      ],
      clearEnv: true,
      env: {
        PATH: `${dir}/bin:${Deno.env.get("PATH") ?? ""}`,
        HOME: dir,
        TMPDIR: dir,
        DENO_DIR: await denoCacheDir(),
        GH_CONFIG_DIR: `${dir}/gh-config`,
        GIT_CONFIG_GLOBAL: `${dir}/.gitconfig`,
        GIT_CONFIG_NOSYSTEM: "1",
        VIBE_AUDIT_DISABLED: "true",
        ...(host.token !== undefined ? { GH_TOKEN: host.token } : {}),
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const read = (name: string) =>
      Deno.readTextFile(`${dir}/${name}`).catch((error) => {
        if (error instanceof Deno.errors.NotFound) return "";
        throw error;
      });
    return {
      code: out.code,
      stdout: new TextDecoder().decode(out.stdout),
      stderr: new TextDecoder().decode(out.stderr),
      calls: await read("calls"),
      probes: (await read("probe.log")).split("\n").filter((l) => l !== ""),
      ambientRan: await read("ambient") !== "",
    };
  } finally {
    await origin.dispose();
    await Deno.remove(dir, { recursive: true });
  }
}

/** The trial ran clean and GitHub was asked to update the branch. */
function assertRefreshed(run: Run) {
  assertEquals(run.code, 0, run.stderr);
  assertStringIncludes(
    run.calls,
    "repos/o/r/pulls/30/update-branch",
    run.stdout + run.stderr,
  );
  const stages = new Set(run.probes.map((line) => line.split(" ")[0]));
  assertEquals(stages, new Set(["clone", "fetch"]), run.stderr);
}

for (const script of ["gate.ts", "post.ts"] as const) {
  Deno.test(`${script} on a managed host clones and fetches as the reviewer App only (Issue #6566)`, async () => {
    const run = await drive(script, { managed: true, token: APP_TOKEN });
    assertRefreshed(run);
    for (const line of run.probes) {
      assertStringIncludes(line, `password=${APP_TOKEN} header=`);
      assert(line.endsWith("header="), line);
    }
    assertEquals(run.ambientRan, false);
  });

  Deno.test(`${script} on an unmanaged host leaves git's own credentials (Issue #6566 control)`, async () => {
    const run = await drive(script, { managed: false, token: APP_TOKEN });
    assertRefreshed(run);
    for (const line of run.probes) {
      assertStringIncludes(line, `password=${AMBIENT}`);
      assertStringIncludes(line, `header=X-Ambient: ${AMBIENT}`);
    }
    assertEquals(run.ambientRan, true);
  });

  for (const [name, token] of [["no", undefined], ["a blank", " "]] as const) {
    Deno.test(`${script} on a managed host refuses ${name} GH_TOKEN before any gh call (Issue #6566)`, async () => {
      const run = await drive(script, {
        managed: true,
        ...(token !== undefined ? { token } : {}),
      });
      assert(run.code !== 0, run.stdout);
      assertStringIncludes(run.stderr, "github_app_required");
      assertStringIncludes(run.stderr, "GH_TOKEN is not set");
      assertEquals(run.calls, "");
    });
  }
}

const PERSONAL_TOKEN = "ghp_synthetic-personal-token";

for (const script of ["gate.ts", "post.ts"] as const) {
  Deno.test(`${script} on a managed host refuses a personal GH_TOKEN before any gh call (Issue #6566)`, async () => {
    const run = await drive(script, { managed: true, token: PERSONAL_TOKEN });
    assert(run.code !== 0, run.stdout);
    assertStringIncludes(run.stderr, "github_app_required");
    assertStringIncludes(run.stderr, "not a GitHub App installation token");
    assert(!(run.stdout + run.stderr).includes(PERSONAL_TOKEN));
    assertEquals(run.calls, "");
  });
}

const NETRC_PASSWORD = "netrc-synthetic-password";
const netrcFor = (machine: string) =>
  `machine ${machine} login someone password ${NETRC_PASSWORD}\n`;

for (const script of ["gate.ts", "post.ts"] as const) {
  Deno.test(`${script} on a managed host refuses a GitHub login in .netrc before any gh call (Issue #6566)`, async () => {
    const run = await drive(script, {
      managed: true,
      token: APP_TOKEN,
      netrc: netrcFor("github.com"),
    });
    assert(run.code !== 0, run.stdout);
    assertStringIncludes(run.stderr, "github_app_required");
    assertStringIncludes(run.stderr, "/.netrc holds a GitHub login");
    assert(!(run.stdout + run.stderr).includes(NETRC_PASSWORD));
    assertEquals(run.calls, "");
  });

  Deno.test(`${script} on an unmanaged host ignores a GitHub login in .netrc (Issue #6566 control)`, async () => {
    const run = await drive(script, {
      managed: false,
      token: APP_TOKEN,
      netrc: netrcFor("github.com"),
    });
    assertRefreshed(run);
  });

  Deno.test(`${script} on a managed host accepts a .netrc for another host (Issue #6566)`, async () => {
    const run = await drive(script, {
      managed: true,
      token: APP_TOKEN,
      netrc: netrcFor("example.com"),
    });
    assertRefreshed(run);
  });
}

Deno.test("post.ts refuses a config that is not valid JSON before any gh call (Issue #6566)", async () => {
  const run = await drive("post.ts", {
    managed: true,
    token: APP_TOKEN,
    config: '{"github_app_required": true, synthetic-config-content',
  });
  assert(run.code !== 0, run.stdout);
  assertStringIncludes(run.stderr, "/config.json is not valid JSON");
  assert(!(run.stdout + run.stderr).includes("synthetic-config-content"));
  assertEquals(run.calls, "");
});
