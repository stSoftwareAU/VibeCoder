/** A repair of a protected milestone PR lands through a fix PR, not a refused push. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  BabysitterParked,
  listBabysitterRetryStates,
} from "../lib/babysitter_retry_state.ts";
import { basePr, BOT, harness, REPO } from "./support/babysitter_harness.ts";
import { fix } from "../commands/fleet_pr_babysitter.ts";

const MILESTONE = "milestone/7524-reporting";
const REFUSED =
  "git push failed: remote: error: GH013: Repository rule violations found";

async function withMilestonePr(
  head: string,
  run: (h: {
    attempt: () => Promise<void>;
    state: ReturnType<typeof harness>["state"];
    created: string[][];
    openFixPrs: unknown[];
    stateDir: string;
  }) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "babysitter-milestone-" });
  const stateDir = `${root}/state`;
  const { state, gh, deps } = harness(stateDir);
  const pr = basePr({ headRefName: head });
  state.pr = pr;
  state.changes = true;
  state.agents.push({});
  state.runFailures.push({
    match: `HEAD:refs/heads/${head}`,
    message: REFUSED,
  });
  const created: string[][] = [];
  const openFixPrs: unknown[] = [];
  const github = (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "list") {
      return Promise.resolve(JSON.stringify(openFixPrs));
    }
    if (args[0] === "pr" && args[1] === "create") {
      created.push(args);
      return Promise.resolve(`https://github.com/${REPO}/pull/55\n`);
    }
    if (
      args.some((a) => /(?:^|\/pull(?:s)?\/)55$/.test(a)) ||
      args[1]?.includes("/compare/")
    ) {
      return Promise.resolve("{}");
    }
    return gh(args);
  };
  try {
    await run({
      state,
      created,
      openFixPrs,
      stateDir,
      attempt: () =>
        fix(
          REPO,
          pr as never,
          [BOT],
          BOT,
          { appId: "1", installationId: "1", privateKeyPath: "/unused" },
          "/unused",
          github,
          () => Promise.resolve(),
          3,
          deps,
        ),
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("a refused push to a protected milestone head becomes a PR into it, and spends no repair attempt", async () => {
  await withMilestonePr(MILESTONE, async (h) => {
    await assertRejects(() => h.attempt(), BabysitterParked, "#55");
    assertEquals(h.created.length, 1);
    const args = h.created[0]!;
    assertEquals(args[args.indexOf("--base") + 1], MILESTONE);
    const branch = args[args.indexOf("--head") + 1]!;
    assert(branch.startsWith("milestone-fix/"), branch);
    assert(
      h.state.commands.some((c) =>
        c.startsWith("git push") && c.includes(branch)
      ),
    );
    const [record] = await listBabysitterRetryStates(h.stateDir, REPO);
    assertEquals(record!.attempts.substantive, 0);
    assertEquals(h.state.dismissals, 0);
  });
});

Deno.test("a milestone PR whose fix PR is still open starts no second repair", async () => {
  await withMilestonePr(MILESTONE, async (h) => {
    h.openFixPrs.push({
      number: 55,
      url: `https://github.com/${REPO}/pull/55`,
      state: "OPEN",
      title: "Address #1",
      headRefName: "milestone-fix/7524-reporting/pr-1-babysitter-x",
      baseRefName: MILESTONE,
      isCrossRepository: false,
      author: { login: BOT },
    });
    await h.attempt();
    assertEquals(h.state.sessions, 0);
    assertEquals(h.created, []);
  });
});

Deno.test("control: a refused push to an ordinary branch raises no fix PR and stays a failure", async () => {
  await withMilestonePr("feature", async (h) => {
    const error = await assertRejects(() => h.attempt(), Error, "GH013");
    assertEquals(error instanceof BabysitterParked, false);
    assertEquals(h.created, []);
  });
});
