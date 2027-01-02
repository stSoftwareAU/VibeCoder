/**
 * The unattended runner of the review-fleet-prs Claude Code skill (run.sh).
 * The gate, the worker's launch plan and the container runtime are stubbed on
 * PATH, so these pin the runner's own contract: one headless round per gate
 * result, run in the worker container (Issue #3293), nothing when nothing is
 * ready, and one runner per machine.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { postTestPolicy } from "../../../.claude/skills/review-fleet-prs/scripts/post.ts";
import {
  effectiveTestPolicy,
  TEST_POLICY_CONFIG_KEYS,
  testModeFor,
} from "../../../.claude/skills/review-fleet-prs/scripts/test_change_policy.ts";
import {
  REVIEW_ROUND_RELAUNCH_EXIT,
  REVIEW_ROUND_STEP_DOWN_RELAUNCH_EXIT,
} from "../lib/review_round.ts";
import { PROVIDER_CREDENTIAL_STAGE_SUFFIX } from "../lib/provider_credential_stage.ts";
const fromFileUrl = (u: URL) => decodeURIComponent(u.pathname);

const RUNNER = fromFileUrl(
  new URL(
    "../../../.claude/skills/review-fleet-prs/scripts/run.sh",
    import.meta.url,
  ),
);

// The old root-level path (Issue #3299): a forwarding shim now sits here,
// `exec`ing scripts/run.sh with the shim's own arguments.
const SHIM = fromFileUrl(
  new URL("../../../.claude/skills/review-fleet-prs/run.sh", import.meta.url),
);

const READY = JSON.stringify({
  ready: [{
    repo: "owner/repo",
    number: 7,
    title: "Fix it",
    headSha: "abc123",
  }],
  skipped: {},
});

// The App token stub prints `tokenOutput` (empty = no pr_reviewer_app) and
// exits `tokenExit`; the gate stub records its token and arguments; the
// escalate stub records its arguments and GH_TOKEN, and exits `escalateExit`.
// The launch-plan stub writes a plan with one named volume, the log
// directory's mount and the checkout's; it names the prepared review image
// (`vibe-coder:test`, holding the Codex CLI) only when asked for a review round,
// else the plain worker image. The `container` stub fails a run of the plain
// worker image as the real one did (no `codex`, exit 127); otherwise it records
// the run's arguments and environment, then runs `$HOME/round` when there is one.
async function fixture(
  gateOutput: string,
  gateExit = 0,
  tokenOutput = '{"token":"ghs_test","login":"stsoftware-pr-reviewer[bot]"}',
  tokenExit = 0,
  escalateExit = 0,
  gateStderr = "",
) {
  const home = await Deno.makeTempDir();
  const bin = `${home}/bin`;
  await Deno.mkdir(bin);
  const stub = async (name: string, body: string) => {
    await Deno.writeTextFile(`${bin}/${name}`, `#!/bin/sh\n${body}\n`);
    await Deno.chmod(`${bin}/${name}`, 0o755);
  };
  await stub(
    "deno",
    `case "$*" in
  *review_log.ts*) echo "$HOME/logs/review-fleet-prs"; exit 0 ;;
  *worker-checkout-update*) echo "$*" >> "$HOME/update-args"
    [ -f "$HOME/update-fails" ] && { echo "git fetch failed: no route" >&2; exit 1; }
    [ -f "$HOME/update-writes" ] && cat "$HOME/update-writes" > "$REVIEW_FLEET_PRS_SELF"
    exit 0 ;;
  *app_token.ts*) printf '%s' '${tokenOutput}'
    [ ${tokenExit} = 0 ] || echo "reviewer App token: Bad credentials" >&2
    exit ${tokenExit} ;;
  *review_cost.ts*) echo "GH_TOKEN=\${GH_TOKEN:-} $*" >> "$HOME/cost-args"
    echo '{"round":"r","attempts":[],"amended":0,"errors":[]}'; exit 0 ;;
  *post.ts*) echo "$*" >> "$HOME/post-args"
    for a in "$@"; do case "$a" in --input=*) cat "\${a#--input=}" >> "$HOME/post-inputs"; echo >> "$HOME/post-inputs" ;; esac; done
    echo '{"posted":true,"outcome":"changes_requested"}'; exit 0 ;;
  *container-launch-plan*) out=""; prev=""
    for a in "$@"; do [ "$prev" = "--out" ] && out="$a"; prev="$a"; done
    echo "$*" > "$HOME/plan-args"
    [ -f "$HOME/no-plan" ] && { echo "Cannot launch: no config" >&2; exit 1; }
    [ -f "$HOME/plan-refused" ] && {
      echo "container-launch-plan: host disk 65.1 GB free of 460.4 GB" >&2
      echo "Refusing to launch: container name is not a plain name"; exit 1; }
    image=vibe-coder:worker
    case "$*" in *--review-round*) image=vibe-coder:test ;; esac
    printf '%s\\000' runtime=fake-runtime "image=$image" \
      exists=image exists=inspect "exists=$image" \
      "ensure=$HOME/ensured" volume=vibe-work volume-resettable=vibe-work \
      run=run run=--rm run=--name run=vibe-coder-plan \
      run=--volume run=vibe-work:/home/vibe/auto-issue-work \
      run=--volume "run=$HOME/logs:/home/vibe/logs" \
      run=--volume "run=$HOME/repo:/workspace:ro" \
      run=--workdir run=/workspace run=--env run=VIBE_BASE_DIR=/workspace \
      "run=$image" > "$out"
    [ -f "$HOME/plan-egress" ] && tr '\\n' '\\000' < "$HOME/plan-egress" >> "$out"
    exit 0 ;;
  *apple_egress_launch_main*) echo "$*" > "$HOME/egress-args"
    [ -f "$HOME/egress-fail" ] && { echo "[egress] apple boom" >&2; exit 1; }
    trap 'echo stopped >> "$HOME/egress-events"; exit 0' TERM
    ready=""; n=0
    for a in "$@"; do
      case "$a" in *apple_egress_launch_main.ts) n=1; continue ;; esac
      [ $n -gt 0 ] && n=$((n + 1)); [ $n = 3 ] && ready="$a"
    done
    printf '%s\\000' run --env HTTPS_PROXY=http://10.0.0.2:3128 --rm \
      --name vibe-coder-plan --network vibe-egress-owned-1-abc \
      --volume vibe-work:/home/vibe/auto-issue-work \
      --volume "$HOME/logs:/home/vibe/logs" \
      --volume "$HOME/repo:/workspace:ro" \
      --workdir /workspace vibe-coder:test > "$ready"
    while :; do sleep 0.1; done ;;
  *claim.ts*) echo "$*" >> "$HOME/claim-args"
    case "$*" in
    *"claim.ts release"*) echo "$*" >> "$HOME/release-args"
      [ -f "$HOME/release-error" ] && { echo "release: boom (HTTP 500)" >&2; exit 1; }
      echo '{"released":1}'; exit 0 ;;
    esac
    [ -f "$HOME/claim-slow" ] && sleep 1
    echo claim >> "$HOME/order"
    [ -f "$HOME/claim-lost" ] && { echo '{"won":false,"id":2}'; exit 0; }
    [ -f "$HOME/claim-error" ] && { echo "claim: boom (HTTP 403)" >&2; exit 1; }
    [ -f "$HOME/claim-garbage" ] && { echo "not json"; exit 0; }
    echo '{"won":true,"id":1}'; exit 0 ;;
  *escalate.ts*) echo "$*" >> "$HOME/escalate-args"
    echo "GH_TOKEN=\${GH_TOKEN:-unset}" >> "$HOME/escalate-env"
    [ ${escalateExit} = 0 ] || echo "escalate: boom" >&2
    exit ${escalateExit} ;;
esac
[ ${gateExit} = 0 ] || echo "gate: boom" >&2
[ -n '${gateStderr}' ] && echo '${gateStderr}' >&2
echo "GH_TOKEN=\${GH_TOKEN:-} $*" > "$HOME/gate-args"
echo '${gateOutput}'; exit ${gateExit}`,
  );
  // The runner's host name, with a space: run.sh must sanitise it (Issue #4398).
  await stub("hostname", "echo 'fleet host'");
  // Not `container`: run.sh appends the usual install directories to PATH,
  // where a real runtime of that name may sit.
  await stub(
    "fake-runtime",
    `case "$1" in
  image) [ -f "$HOME/no-image" ] && exit 1; exit 0 ;;
  kill) echo "$*" >> "$HOME/container-kills"; exit 0 ;;
esac
# Only the prepared review image (vibe-coder:test) holds the Codex CLI the
# round's Astra reviewer needs; the plain worker image has none (Issue #5164).
case "$*" in *vibe-coder:worker*) echo "codex: not found" >&2; exit 127 ;; esac
echo round >> "$HOME/order"
echo "GH_TOKEN=\${GH_TOKEN:-}" > "$HOME/claude-args"
printf '%s\\n' "$@" >> "$HOME/claude-args"
[ -x "$HOME/round" ] && exec "$HOME/round"
exit 0`,
  );
  // The worktree has no .config.json, so the round's test-policy snapshot
  // (Issue #5174) is taken from this one, which holds no policy keys.
  await Deno.writeTextFile(`${home}/config.json`, "{}");
  return home;
}

async function run(home: string, ...args: string[]) {
  return runBash(home, [RUNNER, ...args]);
}

// What the round inside the stub container does, or, when `body` is null,
// no container runtime on PATH at all.
async function claudeStub(home: string, body: string | null) {
  if (body === null) {
    await Deno.remove(`${home}/bin/fake-runtime`);
    return;
  }
  await Deno.writeTextFile(`${home}/round`, `#!/bin/sh\n${body}\n`);
  await Deno.chmod(`${home}/round`, 0o755);
}

// Runs under `bash -x`, to check the minted token is never traced.
async function runTraced(home: string, ...args: string[]) {
  return runBash(home, ["-x", RUNNER, ...args]);
}

async function runBash(
  home: string,
  bashArgs: string[],
  env: Record<string, string> = {},
) {
  const out = await new Deno.Command("bash", {
    args: bashArgs,
    env: {
      HOME: home,
      PATH: `${home}/bin:/usr/bin:/bin`,
      REVIEW_FLEET_PRS_CONFIG: `${home}/config.json`,
      ...env,
    },
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    output: new TextDecoder().decode(out.stdout) +
      new TextDecoder().decode(out.stderr),
  };
}

async function recorded(home: string, file: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(`${home}/${file}`);
  } catch {
    return null;
  }
}
const claudeArgs = (home: string) => recorded(home, "claude-args");

// The prompt the runner wrote for the (one) round.
async function roundPrompt(home: string): Promise<string> {
  const rounds = `${home}/logs/review-fleet-prs/rounds`;
  for await (const entry of Deno.readDir(rounds)) {
    return await Deno.readTextFile(`${rounds}/${entry.name}/prompt.md`);
  }
  throw new Error("no round directory");
}

Deno.test("run.sh --once reviews the gate's ready PRs in one headless round in the worker container", async () => {
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const args = await claudeArgs(home);
  assert(args, "the round was not started");
  // The worker image, run in the entrypoint's review-round mode.
  assertStringIncludes(args, "vibe-coder:test\nreview-round\n--prompt-file\n");
  assertStringIncludes(args, "--claude-args");
  const prompt = await roundPrompt(home);
  assertStringIncludes(prompt, '"repo":"owner/repo","number":7');
  assertStringIncludes(prompt, "do NOT start gate.ts");
  // Every path the round is given is the container's.
  assertStringIncludes(
    prompt,
    "/workspace/.claude/skills/review-fleet-prs/scripts",
  );
  assertStringIncludes(prompt, "--state-dir=/home/vibe/logs/review-fleet-prs");
  // The headless session may write its round files: only an Edit rule on
  // an absolute (//-anchored) path allows that.
  assertStringIncludes(
    args,
    '"Edit(//home/vibe/logs/review-fleet-prs/rounds/',
  );
  // The log sits beside the Vibe Coder's own, not in a hidden directory.
  assertStringIncludes(
    await Deno.readTextFile(`${home}/logs/review-fleet-prs/runner.log`),
    "gate: owner/repo#7",
  );
});

/** The shell commands named by the round's `Bash(<cmd>:*)` rules. */
function bashRuleCommands(args: string): string[] {
  const lines = args.split("\n");
  const json = lines[lines.indexOf("--claude-args") + 1];
  assert(json, "the round was given --claude-args");
  return (JSON.parse(json) as string[])
    .map((rule) => rule.match(/^Bash\((.+):\*\)$/)?.[1])
    .filter((cmd): cmd is string => cmd !== undefined)
    .sort();
}

/** The shell commands the round's prompt says it may run. */
function promptCommands(prompt: string): string[] {
  const flat = prompt.replace(/\s+/g, " ");
  const found = flat.match(
    /Shell commands you may run: (.+?), and the read-only git subcommands \((.+?)\)/,
  );
  const [, commands, gitSubcommands] = found ?? [];
  assert(
    commands && gitSubcommands,
    "the prompt names the commands the round may run",
  );
  return [
    ...commands.split(", "),
    ...gitSubcommands.split(", ").map((sub) => `git ${sub}`),
  ].sort();
}

Deno.test("run.sh tells the round exactly the shell commands its --allowedTools allow, and to pass them to its reviewers (#4501 review)", async () => {
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const args = await claudeArgs(home);
  assert(args, "the round was not started");
  const prompt = await roundPrompt(home);
  const allowed = bashRuleCommands(args);
  assert(allowed.includes("git log"), allowed.join(", "));
  // Every Bash rule is named in the prompt, and every named command has a rule.
  assertEquals(promptCommands(prompt), allowed);
  // The reviewers the round launches get the same paragraph, and are told
  // WebFetch is refused.
  const flat = prompt.replace(/\s+/g, " ");
  assertStringIncludes(flat, "WebFetch is refused");
  assertStringIncludes(
    flat,
    "Every fleet-pr-reviewer agent you launch runs under these same rules",
  );
});

Deno.test("run.sh lets the round write scratch files under /tmp and its own round directory, and nowhere else", async () => {
  // Claude Code refuses a Bash command whose paths lie outside the session's
  // directories, and a file write (mkdir, `> file`) outside acceptEdits, even
  // when the command itself is allowed: after #4501 a round still had ~3
  // commands refused, mostly `ls <round dir>`, `mkdir -p /tmp/…` and
  // `gh … > /tmp/…`.
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const args = await claudeArgs(home);
  assert(args, "the round was not started");
  const lines = args.split("\n");
  const claude = JSON.parse(
    lines[lines.indexOf("--claude-args") + 1]!,
  ) as string[];
  const dirs = claude.flatMap((arg, i) =>
    arg === "--add-dir" ? [claude[i + 1]!] : []
  );
  assertEquals(dirs.length, 2, claude.join(" "));
  assertEquals(dirs[0], "/tmp");
  assert(
    dirs[1]!.startsWith("/home/vibe/logs/review-fleet-prs/rounds/"),
    dirs[1],
  );
  // Only the round's own directory: never the whole state directory.
  assert(dirs[1] !== "/home/vibe/logs/review-fleet-prs/rounds/", dirs[1]);
  assertEquals(claude[claude.indexOf("--permission-mode") + 1], "acceptEdits");
  const flat = (await roundPrompt(home)).replace(/\s+/g, " ");
  assertStringIncludes(flat, "Write scratch files only under /tmp");
});

Deno.test("run.sh --once starts no Claude session when nothing is ready", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(await claudeArgs(home), null);
});

Deno.test("run.sh logs an idle pass as one line with the gate's skip counts", async () => {
  const home = await fixture(
    JSON.stringify({ ready: [], skipped: { "ci-failed": 4, "waiting-ci": 2 } }),
  );
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const log = await runnerLog(home);
  assertStringIncludes(log, "gate: nothing ready (ci-failed 4, waiting-ci 2)");
  assertEquals(log.trim().split("\n").length, 1, log);
});

Deno.test("run.sh --once fails without a Claude session when the gate fails", async () => {
  const home = await fixture("", 1);
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(await claudeArgs(home), null);
});

Deno.test("run.sh refuses to start while another runner holds the lock", async () => {
  const home = await fixture(READY);
  const lock = `${home}/logs/review-fleet-prs/runner.lock`;
  await Deno.mkdir(lock, { recursive: true });
  await Deno.writeTextFile(`${lock}/pid`, String(Deno.pid)); // alive
  const { code, output } = await run(home, "--once");
  assertEquals(code, 1);
  assertStringIncludes(output, "already running");
  assertEquals(await claudeArgs(home), null);
});

Deno.test("run.sh takes over a lock left by a runner that died", async () => {
  const home = await fixture(READY);
  const lock = `${home}/logs/review-fleet-prs/runner.lock`;
  await Deno.mkdir(lock, { recursive: true });
  await Deno.writeTextFile(`${lock}/pid`, "999999"); // no such process
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assert(await claudeArgs(home), "Claude was not started");
});

const APP_TOKEN = JSON.stringify({
  token: "ghs_test",
  login: "stsoftware-pr-reviewer[bot]",
});

Deno.test("run.sh reviews as the reviewer App when pr_reviewer_app is set", async () => {
  const home = await fixture(READY, 0, APP_TOKEN);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const gate = await recorded(home, "gate-args");
  assertStringIncludes(gate!, "GH_TOKEN=ghs_test");
  assertStringIncludes(gate!, "--reviewer=stsoftware-pr-reviewer[bot]");
  assertStringIncludes((await claudeArgs(home))!, "GH_TOKEN=ghs_test");
});

Deno.test("run.sh refuses to review when no reviewer App is configured", async () => {
  const home = await fixture(READY, 0, "");
  const { code, output } = await run(home, "--once");
  assertEquals(code, 1, output);
  assertStringIncludes(output, "reviewer App is not configured");
  assertEquals(await recorded(home, "gate-args"), null);
});

Deno.test("run.sh never falls back to the gh user when the App token fails", async () => {
  const home = await fixture(READY, 0, "", 1);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 1);
  // The reason reaches the terminal, not only the log.
  assertStringIncludes(output, "reviewer App token: Bad credentials");
  assertEquals(await recorded(home, "gate-args"), null);
  assertEquals(await claudeArgs(home), null);
});

Deno.test("run.sh refuses an empty App token instead of falling back", async () => {
  const home = await fixture(READY, 0, '{"token":"","login":"reviewer[bot]"}');
  const { code, output } = await run(home, "--once");
  assertEquals(code, 1, output);
  assertStringIncludes(output, "invalid token response");
  assertEquals(await recorded(home, "gate-args"), null);
  assertStringIncludes(
    (await recorded(home, "escalate-env"))!,
    "GH_TOKEN=reviewer-app-auth-unavailable",
  );
});

Deno.test("run.sh --once also runs housekeep, pruning old round directories", async () => {
  const home = await fixture(READY);
  const roundsDir = `${home}/logs/review-fleet-prs/rounds`;
  await Deno.mkdir(roundsDir, { recursive: true });
  const oldRound = `${roundsDir}/20200101-000000`;
  await Deno.mkdir(oldRound);
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  await Deno.utime(oldRound, old, old);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  let pruned = false;
  try {
    await Deno.stat(oldRound);
  } catch {
    pruned = true;
  }
  assert(pruned, "a round older than 30 days was not pruned");
});

Deno.test("run.sh housekeep empties an oversized service.out in place", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  const dir = `${home}/logs/review-fleet-prs`;
  await Deno.mkdir(dir, { recursive: true });
  const big = `${dir}/service.out`;
  await Deno.writeFile(big, new Uint8Array(10_000_001));
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  // Emptied, not renamed: launchd keeps writing to the same open file.
  assertEquals((await Deno.stat(big)).size, 0);
  // A file at the limit is left alone.
  await Deno.writeFile(big, new Uint8Array(10_000_000));
  await run(home, "--once");
  assertEquals((await Deno.stat(big)).size, 10_000_000);
});

Deno.test("run.sh never traces the minted App token, even under bash -x", async () => {
  const home = await fixture(READY, 0, APP_TOKEN);
  const { code, output } = await runTraced(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(output.includes("ghs_test"), false);
  // The token was still used, just never printed to the trace.
  const gate = await recorded(home, "gate-args");
  assertStringIncludes(gate!, "GH_TOKEN=ghs_test");
  assertStringIncludes((await claudeArgs(home))!, "GH_TOKEN=ghs_test");
});

Deno.test("run.sh escalates a failing gate pass as the reviewer App", async () => {
  const home = await fixture("", 1, APP_TOKEN);
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  const args = await recorded(home, "escalate-args");
  assertStringIncludes(args!, "--result=fail");
  assertStringIncludes(args!, "--error=");
  assertStringIncludes(args!, "gate: boom");
  assertStringIncludes(
    (await recorded(home, "escalate-env"))!,
    "GH_TOKEN=ghs_test",
  );
});

Deno.test("run.sh logs gate.ts's non-fatal stderr even when the gate pass succeeds", async () => {
  // gate.ts reports refused Dependabot upkeep (rebase/auto-merge failures)
  // on stderr while still exiting 0 (#2950); that must still reach the log.
  const home = await fixture(
    JSON.stringify({ ready: [], skipped: {} }),
    0,
    APP_TOKEN,
    0,
    0,
    "owner/repo#7 auto-merge failed: review required",
  );
  const { code } = await run(home, "--once");
  assertEquals(code, 0);
  assertStringIncludes(
    await Deno.readTextFile(`${home}/logs/review-fleet-prs/runner.log`),
    "owner/repo#7 auto-merge failed: review required",
  );
});

Deno.test("run.sh escalates a successful pass as ok", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const args = await recorded(home, "escalate-args");
  assertStringIncludes(args!, "--result=ok");
});

Deno.test("run.sh logs, but does not fail on, an escalate.ts failure", async () => {
  const home = await fixture(
    JSON.stringify({ ready: [], skipped: {} }),
    0,
    APP_TOKEN,
    0,
    1,
  );
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertStringIncludes(
    await Deno.readTextFile(`${home}/logs/review-fleet-prs/runner.log`),
    "escalation failed",
  );
});

const runnerLog = (home: string) =>
  Deno.readTextFile(`${home}/logs/review-fleet-prs/runner.log`);

Deno.test("run.sh fails and escalates a Claude round that exits non-zero", async () => {
  const home = await fixture(READY);
  await claudeStub(home, 'echo "model overloaded" >&2; exit 3');
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  const log = await runnerLog(home);
  assertStringIncludes(log, "round failed (exit 3)");
  assert(!log.includes("round done"), log);
  const args = await recorded(home, "escalate-args");
  assertStringIncludes(args!, "--result=fail");
  assertStringIncludes(args!, "model overloaded");
});

// Issue #5973: the round's container holds one Claude subscription. A round
// that exits a relaunch status — its subscription is spent for a model and
// another in the host pool has budget — is re-planned with every subscription
// tried for that model excluded, and resumes at that model.
async function countPlans(home: string) {
  const path = `${home}/bin/deno`;
  const body = await Deno.readTextFile(path);
  await Deno.writeTextFile(
    path,
    body.replace(
      "#!/bin/sh\n",
      '#!/bin/sh\ncase "$*" in *container-launch-plan*) echo plan >> "$HOME/plans" ;; esac\n',
    ),
  );
}

// A three-subscription host pool behind the plan stub: it honours the
// runner's --exclude-pool-labels as the host selection does (an untried
// subscription first, the first one when all were tried), stages that
// subscription's synthetic token under the round's own name and writes the
// label to --pool-label-out. The round reads the token it was staged.
const POOL = ["sub-a", "sub-b", "sub-c"];
async function poolPlan(home: string) {
  const path = `${home}/bin/deno`;
  const body = await Deno.readTextFile(path);
  const stage =
    `case "$*" in *container-launch-plan*) cname=""; ex=""; lo=""; pv=""
  for a in "$@"; do
    [ "$pv" = "--container-name" ] && cname="$a"
    [ "$pv" = "--exclude-pool-labels" ] && ex="$a"
    [ "$pv" = "--pool-label-out" ] && lo="$a"
    pv="$a"
  done
  echo "exclude=$ex" >> "$HOME/plan-excludes"
  sel=""
  for l in ${POOL.join(" ")}; do
    case ",$ex," in *",$l,"*) ;; *) sel="$l"; break ;; esac
  done
  [ -n "$sel" ] || sel=${POOL[0]}
  d="$HOME/${PROVIDER_CREDENTIAL_STAGE_SUFFIX}/$cname/claude"
  mkdir -p "$d" && echo "CLAUDE_CODE_OAUTH_TOKEN=synthetic-$sel" > "$d/provider.env"
  echo "$d/provider.env" > "$HOME/held-path"
  [ -n "$lo" ] && printf '%s' "$sel" > "$lo" ;;
esac`;
  await Deno.writeTextFile(
    path,
    body.replace("#!/bin/sh\n", () => `#!/bin/sh\n${stage}\n`),
  );
}

// The round's own line: which synthetic token it held and its arguments.
const HELD =
  't=$(cut -d= -f2 "$(cat "$HOME/held-path")"); echo "$t" >> "$HOME/held"';

const runsOf = async (home: string) =>
  (await recorded(home, "held"))!.trim().split("\n");
const excludesOf = async (home: string) =>
  (await recorded(home, "plan-excludes"))!.trim().split("\n");

Deno.test("run.sh relaunches a capped round on each untried subscription in a three-subscription pool until one completes it (Issue #5973)", async () => {
  const home = await fixture(READY);
  await poolPlan(home);
  // A model cap on sub-a and sub-b leaves their budget figures unchanged, so
  // only the exclusion moves the host's choice. sub-c completes the review.
  await claudeStub(
    home,
    `${HELD}\n[ "$t" = synthetic-sub-c ] && exit 0; exit ${REVIEW_ROUND_RELAUNCH_EXIT}`,
  );
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(await runsOf(home), [
    "synthetic-sub-a",
    "synthetic-sub-b",
    "synthetic-sub-c",
  ]);
  assertEquals(await excludesOf(home), [
    "exclude=",
    "exclude=sub-a",
    "exclude=sub-a,sub-b",
  ]);
  const args = (await claudeArgs(home))!;
  assertStringIncludes(args, "\n--tried-labels\nsub-a,sub-b\n");
  assert(!args.includes("--relaunched"), args);
  assert(!args.includes("--start-phase"), args);
  assertStringIncludes(await runnerLog(home), "round done");
  assertStringIncludes((await recorded(home, "escalate-args"))!, "--result=ok");
});

Deno.test("run.sh relaunches at the step-down with that model's own tried list (Issue #5973)", async () => {
  const home = await fixture(READY);
  await poolPlan(home);
  // sub-a's Fable cap relaunches for sub-b; sub-b is then spent for the
  // step-down too, so the round is relaunched at the step-down on a
  // subscription not yet tried for it — sub-a — which completes it.
  await claudeStub(
    home,
    `${HELD}
case "$t" in
  synthetic-sub-a) grep -qx step-down "$HOME/claude-args" && exit 0; exit ${REVIEW_ROUND_RELAUNCH_EXIT} ;;
  synthetic-sub-b) exit ${REVIEW_ROUND_STEP_DOWN_RELAUNCH_EXIT} ;;
esac
exit 1`,
  );
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(await runsOf(home), [
    "synthetic-sub-a",
    "synthetic-sub-b",
    "synthetic-sub-a",
  ]);
  assertEquals(await excludesOf(home), [
    "exclude=",
    "exclude=sub-a",
    "exclude=sub-b",
  ]);
  const args = (await claudeArgs(home))!;
  assertStringIncludes(args, "\n--start-phase\nstep-down\n");
  assertStringIncludes(args, "\n--tried-labels\nsub-b\n");
  assertStringIncludes((await recorded(home, "escalate-args"))!, "--result=ok");
});

Deno.test("run.sh bounds a round's relaunches and runs the last with --relaunched, failing one that still asks (Issue #5973)", async () => {
  const home = await fixture(READY);
  await poolPlan(home);
  await claudeStub(home, `${HELD}\nexit ${REVIEW_ROUND_RELAUNCH_EXIT}`);
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  // One first run and eight relaunches (run.sh's MAX_ROUND_RELAUNCHES).
  assertEquals((await runsOf(home)).length, 9);
  assertEquals((await excludesOf(home)).length, 9);
  assertStringIncludes((await claudeArgs(home))!, "\n--relaunched\n");
  assertStringIncludes(
    await runnerLog(home),
    `round failed (exit ${REVIEW_ROUND_RELAUNCH_EXIT})`,
  );
});

Deno.test("run.sh does not relaunch a round that fails for another reason (Issue #5973)", async () => {
  const home = await fixture(READY);
  await countPlans(home);
  await claudeStub(home, "exit 3");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assert(!(await runnerLog(home)).includes("relaunching"));
  assertEquals((await recorded(home, "plans"))!.trim().split("\n").length, 1);
});

// Issue #5973: the plan stages the selected provider token in the round's own
// run-credentials directory. This prepends that to the plan stub: it records the
// container name and writes a synthetic token under that name. The staging root
// is the TS owner's PROVIDER_CREDENTIAL_STAGE_SUFFIX, so a runner whose literal
// path drifts from it leaves the copy behind and the cleanup tests fail.
async function stageCredentials(home: string) {
  const path = `${home}/bin/deno`;
  const body = await Deno.readTextFile(path);
  const staged = `"$HOME/${PROVIDER_CREDENTIAL_STAGE_SUFFIX}/$cname/claude"`;
  const stage =
    `case "$*" in *container-launch-plan*) cname=""; pv=""; for arg in "$@"; do [ "$pv" = "--container-name" ] && cname="$arg"; pv="$arg"; done; echo "$cname" >> "$HOME/plan-names"; mkdir -p ${staged} && echo "CLAUDE_CODE_OAUTH_TOKEN=synthetic" > ${staged}/provider.env ;; esac`;
  await Deno.writeTextFile(
    path,
    body.replace("#!/bin/sh\n", () => `#!/bin/sh\n${stage}\n`),
  );
}

Deno.test("run.sh removes a stopped round's staged provider credential and leaves a concurrent launch's copy (Issue #5973)", async () => {
  const home = await fixture(READY);
  await stageCredentials(home);
  const concurrent =
    `${home}/${PROVIDER_CREDENTIAL_STAGE_SUFFIX}/vibe-coder-concurrent/claude`;
  await Deno.mkdir(concurrent, { recursive: true });
  await Deno.writeTextFile(
    `${concurrent}/provider.env`,
    "CLAUDE_CODE_OAUTH_TOKEN=concurrent\n",
  );
  await claudeStub(home, "exec sleep 30");
  await runFor(home, 2000, { REVIEW_FLEET_PRS_INTERVAL: "300" });
  // The plan ran for this round, so a copy was staged under its name.
  const name = (await recorded(home, "plan-names"))!.trim();
  assert(name.startsWith("review-fleet-prs-"), name);
  // Stopping the runner removed that round's staged copy...
  await assertRejects(() =>
    Deno.stat(`${home}/${PROVIDER_CREDENTIAL_STAGE_SUFFIX}/${name}`)
  );
  // ...and left the concurrent launch's copy as it was.
  assertEquals(
    await Deno.readTextFile(`${concurrent}/provider.env`),
    "CLAUDE_CODE_OAUTH_TOKEN=concurrent\n",
  );
});

Deno.test("run.sh removes a finished round's staged provider credential (Issue #5973)", async () => {
  const home = await fixture(READY);
  await stageCredentials(home);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const name = (await recorded(home, "plan-names"))!.trim();
  assert(name.startsWith("review-fleet-prs-"), name);
  await assertRejects(() =>
    Deno.stat(`${home}/${PROVIDER_CREDENTIAL_STAGE_SUFFIX}/${name}`)
  );
});

Deno.test("run.sh fails a round whose relaunch cannot be re-planned, and removes the first plan's staged credential (Issue #5973)", async () => {
  const home = await fixture(READY);
  await stageCredentials(home);
  // Prepended ahead of the staging branch: the second plan call fails before
  // it stages anything, as a refused plan would.
  const path = `${home}/bin/deno`;
  const body = await Deno.readTextFile(path);
  await Deno.writeTextFile(
    path,
    body.replace(
      "#!/bin/sh\n",
      () =>
        '#!/bin/sh\ncase "$*" in *container-launch-plan*) [ -f "$HOME/planned" ] && { echo "Cannot launch: no config" >&2; exit 1; }; : > "$HOME/planned" ;; esac\n',
    ),
  );
  await claudeStub(home, `exit ${REVIEW_ROUND_RELAUNCH_EXIT}`);
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertStringIncludes(await runnerLog(home), "round not relaunched");
  // The first plan ran and staged a copy under the round's name...
  const name = (await recorded(home, "plan-names"))!.trim();
  assert(name.startsWith("review-fleet-prs-"), name);
  // ...which is gone although the relaunch never got a plan.
  await assertRejects(() =>
    Deno.stat(`${home}/${PROVIDER_CREDENTIAL_STAGE_SUFFIX}/${name}`)
  );
});

Deno.test("run.sh fails a round whose container runtime is not on PATH, rather than reporting it done", async () => {
  const home = await fixture(READY);
  await claudeStub(home, null);
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  const log = await runnerLog(home);
  assertStringIncludes(log, "round not started");
  assertStringIncludes(log, "cannot run fake-runtime");
  assert(!log.includes("round done"), log);
  assertStringIncludes(
    (await recorded(home, "escalate-args"))!,
    "--result=fail",
  );
});

Deno.test("run.sh reports a round the alarm killed as timed out", async () => {
  const home = await fixture(READY);
  await claudeStub(home, "exec sleep 30");
  const { code } = await runBash(home, [RUNNER, "--once"], {
    REVIEW_FLEET_PRS_ROUND_TIMEOUT: "1",
  });
  assertEquals(code, 1);
  const log = await runnerLog(home);
  assertStringIncludes(log, "round timed out after 1s");
  assert(!log.includes("round done"), log);
  assertStringIncludes(
    (await recorded(home, "escalate-args"))!,
    "--error=round timed out after 1s",
  );
});

Deno.test("run.sh logs round done and escalates ok when the round succeeds", async () => {
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertStringIncludes(await runnerLog(home), "round done");
  assertStringIncludes((await recorded(home, "escalate-args"))!, "--result=ok");
});

// ---------------------------------------------------------------------------
// Issue #3293: the round runs in the worker container, from the worker's own
// launch plan; the subscription and its rotation are the driver's (see
// review_round_test.ts).
// ---------------------------------------------------------------------------

Deno.test("run.sh leaves the worker's named volumes out of the round's container (Issue #3293)", async () => {
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const args = (await claudeArgs(home))!;
  assertEquals(args.includes("vibe-work:"), false, args);
  assertStringIncludes(args, `${home}/logs:/home/vibe/logs`);
  assertStringIncludes(args, `${home}/repo:/workspace:ro`);
  // The plan's ensured directories are made before the run.
  assert((await Deno.stat(`${home}/ensured`)).isDirectory);
});

Deno.test("run.sh passes the reviewer App token to the container by name only (Issue #3293)", async () => {
  const home = await fixture(READY, 0, APP_TOKEN);
  const { code, output } = await runTraced(home, "--once");
  assertEquals(code, 0, output);
  const args = (await claudeArgs(home))!;
  assertStringIncludes(args, "--env\nGH_TOKEN\n");
  // The value reaches the runtime's environment, never its command line,
  // the trace or the round's files.
  assertStringIncludes(args, "GH_TOKEN=ghs_test");
  assertEquals(
    args.split("\n").slice(1).join("\n").includes("ghs_test"),
    false,
  );
  assertEquals(output.includes("ghs_test"), false);
  assertEquals((await roundPrompt(home)).includes("ghs_test"), false);
});

Deno.test("run.sh starts no container without a reviewer App", async () => {
  const home = await fixture(READY, 0, "");
  const { code, output } = await run(home, "--once");
  assertEquals(code, 1, output);
  assertEquals(await claudeArgs(home), null);
});

Deno.test("run.sh fails a pass whose worker image is not built, naming the fix (Issue #3293)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/no-image`, "");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(await claudeArgs(home), null);
  assertStringIncludes(await runnerLog(home), "the review image is missing");
  assertStringIncludes(
    (await recorded(home, "escalate-args"))!,
    "--result=fail",
  );
});

Deno.test("run.sh fails a pass whose worker launch plan fails (Issue #3293)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/no-plan`, "");
  const { code, output } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(await claudeArgs(home), null);
  assertStringIncludes(output, "Cannot launch: no config");
  assertStringIncludes(
    (await recorded(home, "escalate-args"))!,
    "worker container plan failed",
  );
});

// mod.ts reports a refusal on stdout, after its host-disk note on stderr:
// the runner must log the refusal, not the note (Issue #4409).
Deno.test("run.sh logs the launch plan's own refusal, not its host-disk note (Issue #4409)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/plan-refused`, "");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertStringIncludes(
    await runnerLog(home),
    "worker container plan failed: Refusing to launch: container name",
  );
});

// The runtime takes a container name of at most 64 characters, and the
// egress launch derives `<name>-proxy` from it — so a round's name stays
// within 58 even for a long repository name (Issue #4409).
Deno.test("run.sh gives a long repository's round a container name the runtime accepts (Issue #4409)", async () => {
  const entry = (number: number) => ({
    repo: "stSoftwareAU/GRQ-AutoTraderBackTesting",
    number,
    title: "Fix it",
    headSha: "abc123",
  });
  const names: string[] = [];
  for (const number of [230, 231]) {
    const home = await fixture(
      JSON.stringify({ ready: [entry(number)], skipped: {} }),
    );
    const { code, output } = await run(home, "--once");
    assertEquals(code, 0, output);
    const planArgs = (await recorded(home, "plan-args"))!;
    const name = planArgs.match(/--container-name (\S+)/)?.[1] ?? "";
    assert(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,57}$/.test(name), name);
    assert(name.startsWith("review-fleet-prs-"), name);
    names.push(name);
  }
  // Two PRs of one repository still get two names.
  assert(names[0] !== names[1], names.join(" "));
});

// On Apple's runtime the plan's run joins an internal network that only its
// egress proxy reaches; the worker's helper builds both for the round and
// hands back the run to start (Issue #4409).
const APPLE_EGRESS =
  "egress-enforced=false\nproxy-name=vibe-coder-plan-proxy\n";

Deno.test("run.sh starts an Apple round on the network its egress helper built, then stops the helper (Issue #4409)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/plan-egress`, APPLE_EGRESS);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const args = (await claudeArgs(home))!;
  assert(args, "the round was not started");
  assertStringIncludes(args, "--network\nvibe-egress-owned-1-abc\n");
  assertStringIncludes(args, "HTTPS_PROXY=http://10.0.0.2:3128");
  // The helper's run is the round's: its named volumes are still left out.
  assert(!args.includes("vibe-work:"), args);
  assertStringIncludes(args, "vibe-coder:test\nreview-round\n");
  // The helper read the round's own plan and is owned by a live PID.
  const egressArgs = (await recorded(home, "egress-args"))!;
  assert(
    /logs\/review-fleet-prs\/rounds\/[^ ]+\/plan [^ ]+\/plan\.apple-ready [^ ]+ [1-9]\d*$/
      .test(egressArgs.trim()),
    egressArgs,
  );
  assertEquals(await recorded(home, "egress-events"), "stopped\n");
});

Deno.test("run.sh fails, without starting it, a round whose egress helper gives no run (Issue #4409)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/plan-egress`, APPLE_EGRESS);
  await Deno.writeTextFile(`${home}/egress-fail`, "");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(await claudeArgs(home), null);
  assertStringIncludes(
    await runnerLog(home),
    "egress setup failed: [egress] apple boom",
  );
  assertStringIncludes(
    (await recorded(home, "escalate-args"))!,
    "egress setup failed",
  );
});

Deno.test("run.sh refuses a round whose plan needs the docker egress sidecar, rather than start it on an open network (Issue #4409)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(
    `${home}/plan-egress`,
    "egress-enforced=true\nproxy-name=vibe-coder-plan-proxy\n",
  );
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(await claudeArgs(home), null);
  assertStringIncludes(await runnerLog(home), "egress sidecar");
});

Deno.test("run.sh kills a timed-out round's container by name (Issue #3293)", async () => {
  const home = await fixture(READY);
  await claudeStub(home, "exec sleep 30");
  const { code } = await runBash(home, [RUNNER, "--once"], {
    REVIEW_FLEET_PRS_ROUND_TIMEOUT: "1",
  });
  assertEquals(code, 1);
  assertStringIncludes(
    (await recorded(home, "container-kills"))!,
    "kill review-fleet-prs-",
  );
});

// ---------------------------------------------------------------------------
// Issue #3299: the root-level run.sh is now a forwarding shim that execs
// scripts/run.sh; hosts installed before the move still start the old path.
// ---------------------------------------------------------------------------

Deno.test("run.sh's root-level shim reaches scripts/run.sh and runs a headless round (Issue #3299)", async () => {
  const home = await fixture(READY);
  const { code, output } = await runBash(home, [SHIM, "--once"]);
  assertEquals(code, 0, output);
  // A positive signal the call actually reached scripts/run.sh: only
  // scripts/run.sh's own `pass` starts a Claude round in the container.
  const args = await claudeArgs(home);
  assert(args, "the shim did not reach scripts/run.sh (no round was started)");
  assertStringIncludes(
    await runnerLog(home),
    "gate: owner/repo#7",
  );
});

Deno.test("run.sh's root-level shim forwards scripts/run.sh's non-zero exit status (Issue #3299)", async () => {
  // A gate failure is a reliable non-zero case for scripts/run.sh --once.
  const direct = await fixture("", 1);
  const { code: directCode } = await run(direct, "--once");
  assert(directCode !== 0, "scripts/run.sh did not fail as expected");

  const home = await fixture("", 1);
  const { code, output } = await runBash(home, [SHIM, "--once"]);
  assertEquals(code, directCode, output);
  assertEquals(code === 0, false, output);
});

// ---------------------------------------------------------------------------
// Issue #3299: --install must point the service manager at scripts/run.sh,
// not the root-level shim, whichever path is used to invoke it.
// ---------------------------------------------------------------------------

// Stubs the service-manager commands --install shells out to, recording
// their arguments so the generated unit/plist can be inspected.
async function installStubs(home: string, platform: "Darwin" | "Linux") {
  const bin = `${home}/bin`;
  const stub = async (name: string, body: string) => {
    await Deno.writeTextFile(`${bin}/${name}`, `#!/bin/sh\n${body}\n`);
    await Deno.chmod(`${bin}/${name}`, 0o755);
  };
  await stub("uname", `[ "$1" = "-s" ] && echo ${platform}; exit 0`);
  await stub(
    "launchctl",
    `echo "$*" >> "$HOME/launchctl-args"; exit 0`,
  );
  await stub(
    "systemctl",
    `echo "$*" >> "$HOME/systemctl-args"; exit 0`,
  );
  await stub("loginctl", `echo "$*" >> "$HOME/loginctl-args"; exit 0`);
}

Deno.test("run.sh --install writes the scripts/run.sh path into the launchd plist on macOS (Issue #3299)", async () => {
  const home = await fixture(READY);
  await installStubs(home, "Darwin");
  const { code, output } = await run(home, "--install");
  assertEquals(code, 0, output);
  const plist = await Deno.readTextFile(
    `${home}/Library/LaunchAgents/au.com.stsoftware.review-fleet-prs.plist`,
  );
  assertStringIncludes(plist, "<string>" + RUNNER + "</string>");
  assertEquals(plist.includes(`<string>${SHIM}</string>`), false, plist);
});

Deno.test("run.sh --install writes the scripts/run.sh path into the systemd unit on Linux (Issue #3299)", async () => {
  const home = await fixture(READY);
  await installStubs(home, "Linux");
  const { code, output } = await runBash(home, [RUNNER, "--install"], {
    USER: "tester",
  });
  assertEquals(code, 0, output);
  const unit = await Deno.readTextFile(
    `${home}/.config/systemd/user/review-fleet-prs.service`,
  );
  const execStart = unit.split("\n").find((l) => l.startsWith("ExecStart="));
  assert(execStart, unit);
  assertStringIncludes(execStart!, `/bin/bash ${RUNNER}`);
  assert(execStart!.endsWith("/scripts/run.sh"), execStart);
  assertEquals(execStart!.includes(SHIM), false, execStart);
});

Deno.test("run.sh's root-level shim still installs the scripts/run.sh path (Issue #3299)", async () => {
  const home = await fixture(READY);
  await installStubs(home, "Linux");
  const { code, output } = await runBash(home, [SHIM, "--install"], {
    USER: "tester",
  });
  assertEquals(code, 0, output);
  const unit = await Deno.readTextFile(
    `${home}/.config/systemd/user/review-fleet-prs.service`,
  );
  const execStart = unit.split("\n").find((l) => l.startsWith("ExecStart="));
  assert(execStart, unit);
  assert(execStart!.endsWith("/scripts/run.sh"), execStart);
  assertEquals(execStart!.includes(SHIM), false, execStart);
});

// ---------------------------------------------------------------------------
// Which model wrote each review, and what it cost: the round streams
// stream-json, so its own result carries its per-model usage, and once it is
// over the runner adds each review's share of that cost (review_cost.ts).
// ---------------------------------------------------------------------------

Deno.test("run.sh asks the round for stream-json, so its result carries per-model usage", async () => {
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const args = (await claudeArgs(home))!;
  assertStringIncludes(args, '"--output-format","stream-json","--verbose"');
  // The reviewer bot runs on Opus 5.6 at high.
  assertStringIncludes(args, '"--model","claude-opus-5-6","--effort","high"');
});

Deno.test("run.sh prices the round's reviews once the round is over, as the reviewer App", async () => {
  const home = await fixture(READY, 0, APP_TOKEN);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const cost = (await recorded(home, "cost-args"))!;
  assert(cost, "review_cost.ts was not run");
  assertStringIncludes(cost, "GH_TOKEN=ghs_test");
  assertStringIncludes(
    cost,
    `--round-dir=${home}/logs/review-fleet-prs/rounds/`,
  );
  assertStringIncludes(await runnerLog(home), "round cost: ");
});

Deno.test("run.sh still prices a failed round's reviews, and the round stays failed", async () => {
  const home = await fixture(READY);
  await claudeStub(home, "exit 3");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assert(await recorded(home, "cost-args"), "review_cost.ts was not run");
});

Deno.test("run.sh prices nothing when nothing is ready", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(await recorded(home, "cost-args"), null);
});

// ---------------------------------------------------------------------------
// Issues #4395-#4397: one round per ready PR, several at once; a freed slot
// is filled at the next tick; learning from recurring findings runs in a
// round of its own.
// ---------------------------------------------------------------------------

const TWO_READY = JSON.stringify({
  ready: [
    { repo: "owner/repo", number: 7, title: "Fix it", headSha: "abc123" },
    { repo: "owner/repo", number: 8, title: "Fix that", headSha: "def456" },
  ],
  skipped: {},
});

// Every round directory's prompt, by directory name.
async function roundPrompts(home: string): Promise<Map<string, string>> {
  const rounds = `${home}/logs/review-fleet-prs/rounds`;
  const prompts = new Map<string, string>();
  for await (const entry of Deno.readDir(rounds)) {
    try {
      prompts.set(
        entry.name,
        await Deno.readTextFile(`${rounds}/${entry.name}/prompt.md`),
      );
    } catch {
      // A directory with no prompt is not a round.
    }
  }
  return prompts;
}

// Runs the for-ever loop for `ms`, then stops it as a service manager would.
async function runFor(
  home: string,
  ms: number,
  env: Record<string, string> = {},
) {
  const child = new Deno.Command("bash", {
    args: [RUNNER],
    env: {
      HOME: home,
      PATH: `${home}/bin:/usr/bin:/bin`,
      REVIEW_FLEET_PRS_TICK: "1",
      REVIEW_FLEET_PRS_CONFIG: `${home}/config.json`,
      ...env,
    },
    clearEnv: true,
    stdout: "null",
    stderr: "null",
  }).spawn();
  await new Promise((r) => setTimeout(r, ms));
  child.kill("SIGTERM");
  await child.status;
}

const gateLines = (log: string) =>
  log.split("\n").filter((l) => / gate: /.test(l)).length;

Deno.test("run.sh reviews each ready PR in its own round, the rounds running at once (Issue #4395)", async () => {
  const home = await fixture(TWO_READY);
  // Each round waits until both have started: run one after the other, the
  // first would give up and fail.
  await claudeStub(
    home,
    `touch "$HOME/started-$$"
for i in $(seq 50); do
  [ "$(ls "$HOME" | grep -c '^started-')" -ge 2 ] && exit 0
  sleep 0.2
done
echo "rounds ran one at a time" >&2; exit 9`,
  );
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const prompts = [...(await roundPrompts(home)).values()];
  assertEquals(prompts.length, 2);
  // Each round is given its own PR and only that one.
  assertEquals(
    prompts.filter((p) => p.includes('"number":7')).length,
    1,
  );
  assertEquals(
    prompts.filter((p) => p.includes('"number":8')).length,
    1,
  );
  assert(
    prompts.every((p) =>
      !(p.includes('"number":7') && p.includes('"number":8'))
    ),
  );
  const log = await runnerLog(home);
  assertStringIncludes(log, "owner/repo#7: round done");
  assertStringIncludes(log, "owner/repo#8: round done");
});

Deno.test("run.sh names each round's container after its PR, so rounds started together never clash (Issue #4395)", async () => {
  const home = await fixture(TWO_READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const names = [...(await roundPrompts(home)).keys()].sort();
  assertEquals(names.length, 2);
  assert(names[0]!.endsWith("-owner-repo-7"), names[0]);
  assert(names[1]!.endsWith("-owner-repo-8"), names[1]);
});

Deno.test("run.sh asks the gate for as many PRs as pr_reviewer_parallel allows, 3 by default (Issue #4395)", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  await run(home, "--once");
  assertStringIncludes((await recorded(home, "gate-args"))!, "--limit=3");

  const config = `${home}/config.json`;
  await Deno.writeTextFile(config, JSON.stringify({ pr_reviewer_parallel: 1 }));
  await runBash(home, [RUNNER, "--once"], { REVIEW_FLEET_PRS_CONFIG: config });
  assertStringIncludes((await recorded(home, "gate-args"))!, "--limit=1");

  await Deno.writeTextFile(config, JSON.stringify({ pr_reviewer_parallel: 0 }));
  await runBash(home, [RUNNER, "--once"], { REVIEW_FLEET_PRS_CONFIG: config });
  assertStringIncludes((await recorded(home, "gate-args"))!, "--limit=3");
  assertStringIncludes(
    await runnerLog(home),
    "pr_reviewer_parallel must be a whole number above 0",
  );
});

Deno.test("run.sh runs the round on review_model and review_effort from .config.json, Opus 5.6 at high by default", async () => {
  const home = await fixture(READY);
  const config = `${home}/config.json`;
  await Deno.writeTextFile(
    config,
    JSON.stringify({
      review_model: "claude-fable-5-2",
      review_effort: "xhigh",
    }),
  );
  await runBash(home, [RUNNER, "--once"], { REVIEW_FLEET_PRS_CONFIG: config });
  const args = (await claudeArgs(home))!;
  assertStringIncludes(args, '"--model","claude-fable-5-2","--effort","xhigh"');
  assert(
    !args.includes("claude-opus-5-6"),
    "the default model was still used",
  );
});

Deno.test("run.sh refuses an unsafe review_model or review_effort, and falls back to the defaults", async () => {
  const home = await fixture(READY);
  const config = `${home}/config.json`;
  await Deno.writeTextFile(
    config,
    JSON.stringify({ review_model: "x; rm -rf /", review_effort: "ultra" }),
  );
  await runBash(home, [RUNNER, "--once"], { REVIEW_FLEET_PRS_CONFIG: config });
  assertStringIncludes(
    (await claudeArgs(home))!,
    '"--model","claude-opus-5-6","--effort","high"',
  );
  const log = await runnerLog(home);
  assertStringIncludes(
    log,
    "review_model must be a model id (letters, digits, '.', '_' or '-'), not 'x; rm -rf /'; using claude-opus-5-6",
  );
  assertStringIncludes(
    log,
    "review_effort must be one of low, medium, high, xhigh or max, not 'ultra'; using high",
  );
});

Deno.test("run.sh keeps effort high when only review_model is set (independent defaults)", async () => {
  const home = await fixture(READY);
  const config = `${home}/config.json`;
  await Deno.writeTextFile(
    config,
    JSON.stringify({ review_model: "claude-opus-5-5" }),
  );
  await runBash(home, [RUNNER, "--once"], { REVIEW_FLEET_PRS_CONFIG: config });
  assertStringIncludes(
    (await claudeArgs(home))!,
    '"--model","claude-opus-5-5","--effort","high"',
  );
});

Deno.test("run.sh's review round skips learning from recurring findings (Issue #4397)", async () => {
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const prompt = await roundPrompt(home);
  assertStringIncludes(prompt, "Skip step 3 (Learn from recurring");
});

Deno.test("run.sh tells the gate which PRs are in a round, and never starts a PR twice (Issue #4395)", async () => {
  const home = await fixture(READY);
  await claudeStub(home, "exec sleep 30");
  await runFor(home, 3500, { REVIEW_FLEET_PRS_INTERVAL: "1" });
  // The later gate passes ran while PR 7's round was still going.
  assertStringIncludes(
    (await recorded(home, "gate-args"))!,
    "--in-flight=owner/repo#7",
  );
  // The stub gate still reports it; the runner does not start it again.
  assertStringIncludes(
    await runnerLog(home),
    "owner/repo#7: already in a round",
  );
  assertEquals((await roundPrompts(home)).size, 1);
  // Stopping the runner stops the round it left running.
  assertStringIncludes(
    (await recorded(home, "container-kills"))!,
    "kill review-fleet-prs-",
  );
});

Deno.test("run.sh gates again at the next tick after a round succeeds, not after the full interval (Issue #4396)", async () => {
  const home = await fixture(READY);
  await runFor(home, 4000, { REVIEW_FLEET_PRS_INTERVAL: "300" });
  const log = await runnerLog(home);
  assert(gateLines(log) >= 2, log);
});

Deno.test("run.sh waits the full interval after a failed round, so a failing PR is not retried hot (Issue #4396)", async () => {
  const home = await fixture(READY);
  await claudeStub(home, "exit 3");
  await runFor(home, 4000, { REVIEW_FLEET_PRS_INTERVAL: "300" });
  const log = await runnerLog(home);
  assertEquals(gateLines(log), 1, log);
  assertStringIncludes(log, "round failed (exit 3)");
});

// A log.jsonl with these outcomes, and learned-lines saying how many of its
// lines a learning round has already covered.
async function reviewLog(home: string, outcomes: string[], learned: number) {
  const dir = `${home}/logs/review-fleet-prs`;
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(
    `${dir}/log.jsonl`,
    outcomes.map((outcome, i) =>
      JSON.stringify({ repo: "owner/repo", number: i + 1, outcome }) + "\n"
    ).join(""),
  );
  await Deno.writeTextFile(`${dir}/learned-lines`, `${learned}\n`);
}

Deno.test("run.sh runs a learning round for reviews sent back since the last one (Issue #4397)", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  await reviewLog(home, ["approved", "approved", "changes_requested"], 1);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const prompt = await roundPrompt(home);
  assertStringIncludes(prompt, "step '3. Learn from recurring findings'");
  assertStringIncludes(prompt, "lines 2 to 3");
  assertStringIncludes(prompt, "do not review or");
  // Covered now, so the next pass does not learn from them again.
  assertEquals(
    (await Deno.readTextFile(
      `${home}/logs/review-fleet-prs/learned-lines`,
    )).trim(),
    "3",
  );
});

Deno.test("run.sh runs no learning round when nothing was sent back since the last one (Issue #4397)", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  await reviewLog(home, ["changes_requested", "approved", "held"], 1);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(await claudeArgs(home), null);
});

Deno.test("run.sh leaves a failed learning round's reviews to learn from next time (Issue #4397)", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  await reviewLog(home, ["changes_requested"], 0);
  await claudeStub(home, "exit 3");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(
    (await Deno.readTextFile(
      `${home}/logs/review-fleet-prs/learned-lines`,
    )).trim(),
    "0",
  );
});

Deno.test("run.sh's first start learns only from reviews posted from then on (Issue #4397)", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  await reviewLog(home, ["changes_requested", "changes_requested"], 0);
  await Deno.remove(`${home}/logs/review-fleet-prs/learned-lines`);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(await claudeArgs(home), null);
});

// ---------------------------------------------------------------------------
// Issue #4398: several hosts may run the runner. Each ready PR is claimed on
// GitHub before its round starts and released when the round is over; a PR
// another host has claimed gets no round.
// ---------------------------------------------------------------------------

Deno.test("run.sh claims a ready PR for this host, with the round timeout as its lease (Issue #4398)", async () => {
  const home = await fixture(READY);
  const { code, output } = await runBash(home, [RUNNER, "--once"], {
    REVIEW_FLEET_PRS_ROUND_TIMEOUT: "1234",
  });
  assertEquals(code, 0, output);
  assertStringIncludes(
    (await recorded(home, "claim-args"))!,
    "claim.ts claim --repo=owner/repo --number=7 --sha=abc123 --host=fleet-host --ttl=1234",
  );
  assert(await claudeArgs(home), "the round was not started");
});

Deno.test("run.sh caps the claim lease at 7200 seconds when the round timeout is longer (Issue #4398)", async () => {
  const home = await fixture(READY);
  const { code, output } = await runBash(home, [RUNNER, "--once"], {
    REVIEW_FLEET_PRS_ROUND_TIMEOUT: "9000",
  });
  assertEquals(code, 0, output);
  const args = (await recorded(home, "claim-args"))!;
  assertStringIncludes(args, "--ttl=7200");
  assert(!args.includes("--ttl=9000"), args);
  assert(await claudeArgs(home), "the round was not started");
});

Deno.test("run.sh tells the gate this host, so the gate can skip a PR claimed elsewhere (Issue #4398)", async () => {
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertStringIncludes(
    (await recorded(home, "gate-args"))!,
    "--host=fleet-host",
  );
});

Deno.test("run.sh claims a PR before its round's container starts (Issue #4398)", async () => {
  const home = await fixture(READY);
  // The claim answers slowly, so a round started before it would be recorded
  // first, whatever the scheduling.
  await Deno.writeTextFile(`${home}/claim-slow`, "");
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(await recorded(home, "order"), "claim\nround\n");
});

Deno.test("run.sh starts no round for a PR another host has claimed, and escalates no failure (Issue #4398)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/claim-lost`, "");
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(await claudeArgs(home), null);
  assertStringIncludes(await runnerLog(home), "claimed by another host");
  assertStringIncludes(
    (await recorded(home, "escalate-args"))!,
    "--result=ok",
  );
  // Not this host's claim, so not this host's to release.
  assertEquals(await recorded(home, "release-args"), null);
});

Deno.test("run.sh fails and escalates a PR whose claim fails, starting no round (Issue #4398)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/claim-error`, "");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(await claudeArgs(home), null);
  const args = (await recorded(home, "escalate-args"))!;
  assertStringIncludes(args, "--result=fail");
  assertStringIncludes(args, "claim failed");
  assertStringIncludes(args, "HTTP 403");
});

Deno.test("run.sh treats claim output that is not a won answer as a failed claim (Issue #4398)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/claim-garbage`, "");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(await claudeArgs(home), null);
  assertStringIncludes(
    (await recorded(home, "escalate-args"))!,
    "malformed claim output",
  );
});

Deno.test("run.sh releases a PR's claim once its round is done (Issue #4398)", async () => {
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertStringIncludes(
    (await recorded(home, "release-args"))!,
    "claim.ts release --repo=owner/repo --number=7 --host=fleet-host",
  );
});

Deno.test("run.sh releases a PR's claim after its round fails (Issue #4398)", async () => {
  const home = await fixture(READY);
  await claudeStub(home, "exit 3");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertStringIncludes(
    (await recorded(home, "release-args"))!,
    "--repo=owner/repo --number=7 --host=fleet-host",
  );
});

Deno.test("run.sh releases a PR's claim after its round times out (Issue #4398)", async () => {
  const home = await fixture(READY);
  await claudeStub(home, "exec sleep 30");
  const { code } = await runBash(home, [RUNNER, "--once"], {
    REVIEW_FLEET_PRS_ROUND_TIMEOUT: "1",
  });
  assertEquals(code, 1);
  assertStringIncludes(
    (await recorded(home, "release-args"))!,
    "--repo=owner/repo --number=7 --host=fleet-host",
  );
});

Deno.test("run.sh releases a PR's claim when its round's container cannot start (Issue #4398)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/no-image`, "");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(await claudeArgs(home), null);
  assertStringIncludes(
    (await recorded(home, "release-args"))!,
    "--repo=owner/repo --number=7 --host=fleet-host",
  );
});

Deno.test("run.sh logs, but does not fail on, a failed claim release (Issue #4398)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/release-error`, "");
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const log = await runnerLog(home);
  assertStringIncludes(log, "could not release the claim");
  assertStringIncludes(log, "release: boom (HTTP 500)");
});

Deno.test("run.sh releases the claim of a round it leaves running when it stops (Issue #4398)", async () => {
  const home = await fixture(READY);
  await claudeStub(home, "exec sleep 30");
  await runFor(home, 2000, { REVIEW_FLEET_PRS_INTERVAL: "300" });
  assertStringIncludes(
    (await recorded(home, "release-args"))!,
    "--repo=owner/repo --number=7 --host=fleet-host",
  );
});

// ---------------------------------------------------------------------------
// Issue #5127: the round's own Codex home, on the log directory's mount.
// ---------------------------------------------------------------------------

const CODEX_ENV =
  "--env\nVIBE_REVIEW_CODEX_HOME=/home/vibe/logs/review-fleet-prs/codex\n";

Deno.test("run.sh gives the round its own Codex home on the log directory's mount, owner-only (Issue #5127)", async () => {
  const home = await fixture(READY);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const args = (await claudeArgs(home))!;
  assert(args, "the round was not started");
  assertStringIncludes(args, CODEX_ENV);
  assert(
    args.indexOf(CODEX_ENV) < args.indexOf("vibe-coder:test\nreview-round\n"),
    args,
  );
  const codexHome = `${home}/logs/review-fleet-prs/codex`;
  const info = await Deno.stat(codexHome);
  assert(info.isDirectory);
  assertEquals(info.mode! & 0o777, 0o700);
  // run.sh writes no login: it is the operator's own.
  await assertRejects(() => Deno.stat(`${codexHome}/auth.json`));
});

Deno.test("run.sh keeps the round Codex home's login across passes (Issue #5127)", async () => {
  const home = await fixture(READY);
  const codexHome = `${home}/logs/review-fleet-prs/codex`;
  await Deno.mkdir(`${home}/logs/review-fleet-prs/rounds/stale`, {
    recursive: true,
  });
  await Deno.mkdir(codexHome, { recursive: true });
  await Deno.writeTextFile(`${codexHome}/auth.json`, '{"fake":"login"}');
  await Deno.chmod(`${codexHome}/auth.json`, 0o600);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  assertEquals(
    await Deno.readTextFile(`${codexHome}/auth.json`),
    '{"fake":"login"}',
  );
});

Deno.test("run.sh passes the round's Codex home on an Apple round too (Issue #5127)", async () => {
  const home = await fixture(READY);
  await Deno.writeTextFile(`${home}/plan-egress`, APPLE_EGRESS);
  const { code, output } = await run(home, "--once");
  assertEquals(code, 0, output);
  const args = (await claudeArgs(home))!;
  assertStringIncludes(args, "--network\nvibe-egress-owned-1-abc\n");
  assertStringIncludes(args, CODEX_ENV);
});

Deno.test("run.sh fails a round whose Codex home cannot be created, without starting it (Issue #5127)", async () => {
  const home = await fixture(READY);
  await Deno.mkdir(`${home}/logs/review-fleet-prs`, { recursive: true });
  await Deno.writeTextFile(`${home}/logs/review-fleet-prs/codex`, "");
  const { code } = await run(home, "--once");
  assertEquals(code, 1);
  assertEquals(await claudeArgs(home), null);
  assertStringIncludes(await runnerLog(home), "Codex home");
});

Deno.test("run.sh hands the round a read-only snapshot of only the test-change policy, which post.ts reads (Issue #5174)", async () => {
  const home = await fixture(READY);
  // A distinct value for every policy key, so a dropped or swapped key shows.
  // The other keys hold secret-looking values that must not reach the round.
  // The three old trust lists are no longer policy keys (Issue #6516), so
  // they must stay out of the snapshot too.
  const alt = {
    allowed_authors: ["nleck"],
    authorized_commenters: ["commenter"],
    pr_reviewers: ["reviewer"],
    exclusion_team: "acme/vibe-workers",
    github_user: "VibeCoderST",
    fleet_pr_authors: ["fleet-author"],
    service_accounts: ["stsoftware-pr-reviewer[bot]"],
    pr_reviewer_test_hold_repos: ["acme/held"],
    pr_reviewer_auto_release: ["acme/old"],
    github_token: "ghp_secretvalue",
    pr_reviewer_app: { private_key_path: "/secret/key.pem" },
  };
  await Deno.mkdir(`${home}/alt`);
  await Deno.writeTextFile(`${home}/alt/config.json`, JSON.stringify(alt));
  const { code, output } = await runBash(home, [RUNNER, "--once"], {
    REVIEW_FLEET_PRS_CONFIG: `${home}/alt/config.json`,
  });
  assertEquals(code, 0, output);
  assert(await claudeArgs(home), "the round was not started");

  const roundsDir = `${home}/logs/review-fleet-prs/rounds`;
  const dirs: string[] = [];
  for await (const entry of Deno.readDir(roundsDir)) dirs.push(entry.name);
  assertEquals(dirs.length, 1, "one round directory");
  const snapshotPath = `${roundsDir}/${dirs[0]}/test-policy.json`;
  const snapshotText = await Deno.readTextFile(snapshotPath);
  assertEquals(
    Object.keys(JSON.parse(snapshotText)).sort(),
    [...TEST_POLICY_CONFIG_KEYS].sort(),
  );
  assert(!snapshotText.includes("ghp_secretvalue"), "no credential in it");
  assert(!snapshotText.includes("/secret/key.pem"), "no App key path in it");
  assertEquals((await Deno.stat(snapshotPath)).mode! & 0o222, 0, "read-only");

  // The prompt gives post.ts the snapshot by its container path, which post.ts
  // reads from the host's log directory.
  const prompt = await roundPrompt(home);
  const containerPath = `/home/vibe/logs/review-fleet-prs/rounds/${
    dirs[0]
  }/test-policy.json`;
  const configArg = /--config=(\S+)/.exec(prompt)?.[1] ?? "";
  assertEquals(configArg, containerPath);
  assertStringIncludes(
    prompt,
    "Pass this policy context verbatim to every reviewer",
  );
  assertStringIncludes(
    prompt,
    `The authoritative test-change policy is ${containerPath}.`,
  );
  assertStringIncludes(prompt, "stop the round without posting a review");
  assertStringIncludes(
    prompt,
    "Reassess earlier trust findings using this snapshot",
  );
  const hostPath = `${home}/logs/${configArg.slice("/home/vibe/logs/".length)}`;
  const policy = await postTestPolicy([
    "--input=x.json",
    `--config=${hostPath}`,
  ]);
  assertEquals(policy, effectiveTestPolicy(alt));
  assertEquals(testModeFor(policy, "acme/held"), "hold-all");
  assertEquals(policy.exclusionTeam, "acme/vibe-workers");
  assert(!snapshotText.includes("commenter"), "no old trust list in it");
  assert(policy.fleetWorkerLogins.includes("stsoftware-pr-reviewer[bot]"));
});

Deno.test("run.sh starts no round when the test-change policy cannot be snapshotted, and releases its claim (Issue #5174)", async () => {
  const home = await fixture(READY);
  const { code, output } = await runBash(home, [RUNNER, "--once"], {
    REVIEW_FLEET_PRS_CONFIG: `${home}/no-such/config.json`,
  });
  assertEquals(code, 1, output);
  assertEquals(await claudeArgs(home), null, "no round was started");
  assertStringIncludes(
    await runnerLog(home),
    "test-change policy snapshot failed",
  );
  const released = await recorded(home, "release-args");
  assert(released, "the claim was released");
  assertStringIncludes(released, "--number=7");
});

// Runs the loop for a few seconds, watching `$HOME/watched-run.sh` as its own
// script, and returns its log and output.
async function loopBriefly(home: string) {
  await Deno.writeTextFile(`${home}/watched-run.sh`, "old");
  const child = new Deno.Command("bash", {
    args: [RUNNER],
    env: {
      HOME: home,
      PATH: `${home}/bin:/usr/bin:/bin`,
      REVIEW_FLEET_PRS_TICK: "1",
      REVIEW_FLEET_PRS_CONFIG: `${home}/config.json`,
      REVIEW_FLEET_PRS_SELF: `${home}/watched-run.sh`,
    },
    clearEnv: true,
    stdout: "null",
    stderr: "piped",
  }).spawn();
  const stderr = new Response(child.stderr).text();
  await new Promise((r) => setTimeout(r, 2500));
  child.kill("SIGTERM");
  await child.status;
  return { log: await runnerLog(home), stderr: await stderr };
}
const updates = async (home: string) =>
  ((await recorded(home, "update-args")) ?? "").trim().split("\n").filter(
    Boolean,
  );

Deno.test("run.sh gets the latest code from GitHub before it starts, and starts on it (Issue #6537)", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  await Deno.writeTextFile(`${home}/update-writes`, "new");
  const { log, stderr } = await loopBriefly(home);
  const calls = await updates(home);
  // Once by the copy that started, once by the updated copy it became.
  assertEquals(calls.length, 2, stderr);
  assertStringIncludes(calls[0]!, "--base-dir");
  // A managed host's fetch mints an App token in this process, so it needs
  // GitHub's API and no other host (Issue #6566).
  assertEquals(
    calls[0]!.split(" ").filter((a) => a.startsWith("--allow-net")),
    ["--allow-net=api.github.com"],
  );
  assertStringIncludes(stderr, "starting on the updated run.sh");
  // The outdated copy never ran a pass: only the updated one started.
  assertEquals(log.split("runner started").length - 1, 1, log);
});

Deno.test("run.sh starts on the code it has, and says so, when GitHub cannot be reached (Issue #6537)", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  await Deno.writeTextFile(`${home}/update-fails`, "");
  const { log, stderr } = await loopBriefly(home);
  assertStringIncludes(stderr, "git fetch failed: no route");
  assertStringIncludes(log, "could not get the latest code from GitHub");
  assertStringIncludes(log, "runner started");
  assertStringIncludes(log, "gate: nothing ready");
});

Deno.test("run.sh --once leaves the checkout as it is: it is run by hand, from trees with work in them", async () => {
  const home = await fixture(JSON.stringify({ ready: [], skipped: {} }));
  await run(home, "--once");
  assertEquals(await updates(home), []);
});

// `run.sh --heal` on a host of `os` whose runner failed `consecutive` passes.
// Returns the service manager's calls; `loaded` is whether it runs the service.
async function heal(
  os: "Darwin" | "Linux",
  consecutive: number,
  { loaded = true, restarts = true } = {},
) {
  const home = await fixture("");
  const stub = async (name: string, body: string) => {
    await Deno.writeTextFile(`${home}/bin/${name}`, `#!/bin/sh\n${body}\n`);
    await Deno.chmod(`${home}/bin/${name}`, 0o755);
  };
  await stub("uname", `echo ${os}`);
  const manager = `echo "$*" >> "$HOME/service-calls"
case "$*" in
  print*|*is-active*) exit ${loaded ? 0 : 1} ;;
  *) exit ${restarts ? 0 : 1} ;;
esac`;
  await stub("launchctl", manager);
  await stub("systemctl", manager);
  await Deno.writeTextFile(
    `${home}/failures.json`,
    JSON.stringify({ consecutive }),
  );
  const { code, output } = await run(home, "--heal", home);
  const calls = (await recorded(home, "service-calls")) ?? "";
  return { code, output, calls, updated: await updates(home) };
}

Deno.test("run.sh --heal restarts a service whose passes keep failing, on macOS and Linux (Issue #6556)", async () => {
  const mac = await heal("Darwin", 6);
  assertEquals(mac.code, 0, mac.output);
  assert(
    /^kickstart -k gui\/\d+\/au\.com\.stsoftware\.review-fleet-prs$/m.test(
      mac.calls,
    ),
    mac.calls,
  );
  assertStringIncludes(mac.output, "after 6 failed passes");
  // It only restarts the service; the restarted runner updates the checkout.
  assertEquals(mac.updated, []);
  const linux = await heal("Linux", 76);
  assertStringIncludes(
    linux.calls,
    "--user restart review-fleet-prs.service",
  );
});

Deno.test("run.sh --heal leaves a healthy, briefly failing or stopped service alone (Issue #6556)", async () => {
  for (const os of ["Darwin", "Linux"] as const) {
    for (const failures of [0, 5]) {
      const { code, output, calls } = await heal(os, failures);
      assertEquals([code, output, calls], [0, "", ""]);
    }
    const stopped = await heal(os, 76, { loaded: false });
    assertEquals([stopped.code, stopped.output], [0, ""]);
    assert(!/kickstart|restart/.test(stopped.calls), stopped.calls);
  }
  // No runner has ever run here.
  const home = await fixture("");
  const { code, output } = await run(home, "--heal", `${home}/absent`);
  assertEquals([code, output], [0, ""]);
});

Deno.test("run.sh --heal fails when the service cannot be restarted (Issue #6556)", async () => {
  const { code, output } = await heal("Darwin", 6, { restarts: false });
  assertEquals(code, 1);
  assert(!output.includes("restarted"), output);
});

Deno.test("run.sh escalates an uncaught error's message, not its last stack frame (Issue #6537)", async () => {
  const esc = "\u001b";
  const home = await fixture(
    "",
    1,
    APP_TOKEN,
    0,
    0,
    `${esc}[0m${esc}[1m${esc}[31merror${esc}[0m: Uncaught (in promise) Error: Cannot resolve the log directory
  return new Error(
         ${esc}[31m^${esc}[0m
    at ${esc}[36mstateDir${esc}[0m (file:///x/review_log.ts:116:14)
    at async ${esc}[0m${esc}[36mfile:///x/gate.ts${esc}[0m:${esc}[33m1958${esc}[0m:23`,
  );
  await run(home, "--once");
  const args = (await recorded(home, "escalate-args"))!;
  assertStringIncludes(
    args,
    "--error=gate failed: Error: Cannot resolve the log directory",
  );
  assert(!args.includes(esc), args);
  assert(!args.includes("gate.ts:1958"), args);
});

Deno.test("run.sh restarts on its updated script once its rounds finish, so an update never leaves it on stale permission flags", async () => {
  const home = await fixture(READY);
  // The round is still going when the update lands.
  await claudeStub(home, "sleep 3");
  // Stands in for run.sh on disk, which the worker's hourly hard reset rewrites.
  const watched = `${home}/watched-run.sh`;
  await Deno.writeTextFile(watched, "old");
  const child = new Deno.Command("bash", {
    args: [RUNNER],
    env: {
      HOME: home,
      PATH: `${home}/bin:/usr/bin:/bin`,
      REVIEW_FLEET_PRS_TICK: "1",
      REVIEW_FLEET_PRS_CONFIG: `${home}/config.json`,
      REVIEW_FLEET_PRS_SELF: watched,
    },
    clearEnv: true,
    stdout: "null",
    stderr: "null",
  }).spawn();
  await new Promise((r) => setTimeout(r, 1500));
  await Deno.writeTextFile(watched, "new");
  await new Promise((r) => setTimeout(r, 6000));
  child.kill("SIGTERM");
  await child.status;
  const log = await runnerLog(home);
  const at = (s: string) => log.indexOf(s);
  assert(at("run.sh changed on disk") >= 0, log);
  // No new round starts while it drains, and it restarts only after the
  // running round is done.
  const draining = log.slice(
    at("run.sh changed on disk"),
    at("restarting on the updated run.sh"),
  );
  assert(!draining.includes("round started"), log);
  assert(at("round done") > at("run.sh changed on disk"), log);
  assert(at("restarting on the updated run.sh") > at("round done"), log);
  // The new process starts and takes the lock (the old one released it),
  // then reviews again.
  assertEquals(log.split("runner started").length - 1, 2, log);
  assert(log.lastIndexOf("round started") > at("restarting on"), log);
  assert(!log.includes("already running"), log);
});
