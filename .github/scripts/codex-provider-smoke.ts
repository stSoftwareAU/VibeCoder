/**
 * Real Codex CLI acceptance probe (issue 6268): the worker's own argv,
 * environment, reviewer guard, progress tracker and output adapter against a
 * loopback Responses API and a loopback MCP server.
 *
 * It proves what a stub cannot: that the installed CLI accepts fresh, resumed
 * and reviewer runs, sends the explicit model and effort, asks nobody to
 * approve anything, reports MCP progress the worker can tell from a stall,
 * recovers after a cancelled turn, and words its failures so that the worker
 * classifies them. Synthetic key, no external network, no live model.
 */
import { agentProviderById } from "../../worker/deno/lib/agent_provider.ts";
import { AgentProgressTracker } from "../../worker/deno/lib/agent_progress.ts";
import {
  buildCodexArgs,
  composeCodexPrompt,
} from "../../worker/deno/lib/codex_executor.ts";
import { probeCodexSubscriptionQuota } from "../../worker/deno/lib/codex_quota.ts";
import { reviewRoundGuardSettings } from "../../worker/deno/lib/review_round_guard.ts";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type Json = Record<string, unknown>;
interface ModelRequest {
  model?: string;
  reasoning?: { effort?: string };
  service_tier?: string;
  input?: Json[];
}

const codex = agentProviderById("codex");
check(codex?.stdinBody, "codex provider missing");
const { stdinBody } = codex;

const MODEL = "gpt-5.5";
const EFFORT = "high";
const decoder = new TextDecoder();

const root = await Deno.makeTempDir({ prefix: "codex-smoke-" });
const home = `${root}/home`;
const codexHome = `${root}/codex-home`;
const cwd = `${root}/repo`;
for (const dir of [home, codexHome, cwd]) await Deno.mkdir(dir);

// A stdio MCP server speaking the 2026-07-28 protocol. `long` returns a task
// the client has to poll; `stall` never answers.
const server = `${root}/mcp.mjs`;
await Deno.writeTextFile(
  server,
  `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(process.argv[2], String(process.pid));
const send = (id, result) => console.log(JSON.stringify({
  jsonrpc: "2.0", id, result: { resultType: "complete", ...result },
}));
const task = (status, statusMessage) => {
  const now = new Date().toISOString();
  return { taskId: "t1", status, statusMessage, createdAt: now,
    lastUpdatedAt: now, ttlMs: 60000, pollIntervalMs: 200 };
};
const tool = (name) => ({
  name, description: "fixture", inputSchema: { type: "object", properties: {} },
});
let polls = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "server/discover") {
    send(id, {
      supportedVersions: ["2026-07-28"], ttlMs: 0, cacheScope: "private",
      capabilities: {
        tools: {}, extensions: { "io.modelcontextprotocol/tasks": {} },
      },
      serverInfo: { name: "fixture", version: "1" },
    });
  } else if (method === "tools/list") {
    send(id, {
      ttlMs: 0, cacheScope: "private", tools: [tool("long"), tool("stall")],
    });
  } else if (method === "tools/call" && params.name === "long") {
    send(id, { resultType: "task", ...task("working", "accepted") });
  } else if (method === "tasks/get") {
    polls++;
    send(id, polls < 3 ? task("working", "step " + polls) : {
      ...task("completed", "finished"),
      result: { content: [{ type: "text", text: "task-result" }] },
    });
  } else if (method !== "tools/call") send(id, {});
});
`,
);
const serverPid = `${root}/mcp.pid`;
const mcpConfigPath = `${root}/mcp.json`;
const missingMcpConfigPath = `${root}/missing-mcp.json`;
const mcpConfig = (command: string) =>
  JSON.stringify({
    mcpServers: { fixture: { command, args: [server, serverPid] } },
  });
await Deno.writeTextFile(mcpConfigPath, mcpConfig("node"));
await Deno.writeTextFile(missingMcpConfigPath, mcpConfig(`${root}/absent`));

type Reply = Json | { status: number; error: Json };
let requests: ModelRequest[] = [];
let replies: Reply[] = [];
/** The Responses API stream for one output item. */
function stream(item: Json): Response {
  const events = [
    { type: "response.created", response: { id: "r" } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "r",
        usage: {
          input_tokens: 12,
          input_tokens_details: { cached_tokens: 4 },
          output_tokens: 3,
          output_tokens_details: null,
          total_tokens: 15,
        },
      },
    },
  ];
  return new Response(
    events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const answer: Json = {
  type: "message",
  role: "assistant",
  id: "m",
  content: [{ type: "output_text", text: "fixture done" }],
};
const api = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen: () => {} },
  async (request) => {
    requests.push(await request.json());
    const reply = replies.shift() ?? answer;
    if ("error" in reply) {
      return Response.json({ error: reply.error }, {
        status: reply.status as number,
      });
    }
    return stream(reply);
  },
);

// Only the endpoint and the retry count differ from a worker's home. The key
// lives in auth.json because the worker withholds key variables from a child
// that has a CODEX_HOME.
await Deno.writeTextFile(
  `${codexHome}/config.toml`,
  `model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${api.addr.port}/v1"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
request_max_retries = 1
stream_max_retries = 1
`,
);
await Deno.writeTextFile(
  `${codexHome}/auth.json`,
  JSON.stringify({ OPENAI_API_KEY: "synthetic-fixture-key" }),
);
const childEnv = codex.buildChildEnv({
  PATH: Deno.env.get("PATH") ?? "",
  HOME: home,
  CODEX_HOME: codexHome,
  ANTHROPIC_API_KEY: "synthetic-other-vendor-key",
  NO_PROXY: "127.0.0.1",
});

let callCount = 0;
const call = (name: string, args: Json, namespace?: string): Json => ({
  type: "function_call",
  id: `f${++callCount}`,
  call_id: `c${callCount}`,
  name,
  arguments: JSON.stringify(args),
  ...(namespace ? { namespace } : {}),
});
const shell = (cmd: string, extra: Json = {}) =>
  call("exec_command", { cmd, ...extra });

interface Run {
  args: string[];
  stdin: string;
  replies?: Reply[];
  /** Stop the CLI once a tool call is in flight, as a worker watchdog does. */
  cancelInFlight?: boolean;
}

/** One CLI run, fed to the worker's tracker and output adapter as it streams. */
async function run(options: Run) {
  requests = [];
  replies = options.replies ?? [];
  const child = new Deno.Command(codex!.binary, {
    args: options.args,
    cwd,
    clearEnv: true,
    env: childEnv,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(120_000),
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(options.stdin));
  await writer.close();
  const stderrText = new Response(child.stderr).text();
  const tracker = new AgentProgressTracker({ phase: "smoke", log: () => {} });
  let stdout = "";
  let sawInFlight = false;
  let cancelled = false;
  for await (const chunk of child.stdout) {
    const text = decoder.decode(chunk, { stream: true });
    stdout += text;
    tracker.feed(text);
    if (!tracker.activityInFlight()) continue;
    sawInFlight = true;
    if (options.cancelInFlight && !cancelled) {
      cancelled = true;
      child.kill("SIGTERM");
    }
  }
  const { code } = await child.status;
  const stderr = await stderrText;
  const decoded = codex!.output!.decode(stdout);
  return {
    code,
    decoded,
    failure: codex!.output!.classify(
      { stdout, stderr, exitCode: code, cancelled },
      decoded,
    ),
    sawInFlight,
    stillInFlight: tracker.activityInFlight(),
    requests: [...requests],
    /** What the CLI told the model its tool calls returned. */
    results: (requests.at(-1)?.input ?? [])
      .filter((item) => item.type === "function_call_output")
      .map((item) => JSON.stringify(item.output)),
    log: `${stdout}\n${stderr}`,
  };
}

/** A run the way `claude_runner.ts` composes one for this provider. */
function provider(options: {
  prompt?: string;
  replies?: Reply[];
  resume?: string;
  mcpConfigPath?: string;
  cancelInFlight?: boolean;
}) {
  const request = {
    prompt: options.prompt ?? "fixture prompt",
    model: MODEL,
    effort: EFFORT,
    promptViaStdin: true,
    ...(options.mcpConfigPath ? { mcpConfigPath: options.mcpConfigPath } : {}),
    ...(options.resume
      ? {
        sessionResumeState: {
          sessionId: options.resume,
          phaseCount: 1,
          providerId: "codex",
        },
      }
      : {}),
  };
  return run({
    args: codex!.buildInvocation(request),
    stdin: stdinBody!(request),
    ...(options.replies ? { replies: options.replies } : {}),
    ...(options.cancelInFlight ? { cancelInFlight: true } : {}),
  });
}

type Outcome = Awaited<ReturnType<typeof run>>;
/** A finished run: clean exit, decoded answer, routing exactly as asked. */
function completed(outcome: Outcome, what: string, turns: number) {
  check(
    outcome.code === 0 && outcome.decoded.status === "completed" &&
      outcome.decoded.text === "fixture done" && !outcome.failure &&
      !outcome.stillInFlight,
    `${what}: exit ${outcome.code}\n${outcome.log}`,
  );
  // One more request than expected would be an approval reviewer or a retry.
  check(
    outcome.requests.length === turns,
    `${what}: ${outcome.requests.length} model requests, expected ${turns}`,
  );
  for (const { model, reasoning, service_tier } of outcome.requests) {
    check(
      model === MODEL && reasoning?.effort === EFFORT &&
        service_tier === undefined,
      `${what}: sent ${model}/${reasoning?.effort}/${service_tier}`,
    );
  }
}

const exists = (path: string) =>
  Deno.stat(path).then(() => true, (error) => {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  });

/** Whether a process still runs; one that exited but was not reaped does not. */
const running = async (pid: string) => {
  // `cat`, because Deno refuses to read under /proc without --allow-all.
  const { success, stdout } = await new Deno.Command("cat", {
    args: [`/proc/${pid}/stat`],
    clearEnv: true,
    env: { PATH: Deno.env.get("PATH") ?? "" },
    stdin: "null",
    stderr: "null",
  }).output();
  if (!success) return false;
  const stat = decoder.decode(stdout);
  // The state follows the parenthesised command name.
  return !["Z", "X"].includes(stat.slice(stat.lastIndexOf(")") + 2)[0] ?? "");
};

try {
  // Defaults the worker does not leave to the CLI, read back from the CLI.
  const roleArgs = buildCodexArgs({
    prompt: "",
    orchestrationRole: "reviewer",
  });
  const features = await new Deno.Command(codex.binary, {
    args: [
      ...roleArgs.flatMap((arg) =>
        arg.startsWith("features.") ? ["-c", arg] : []
      ),
      "features",
      "list",
    ],
    clearEnv: true,
    env: childEnv,
    stdin: "null",
    stderr: "piped",
  }).output();
  check(
    features.success,
    `features list: ${decoder.decode(features.stderr).trim().slice(0, 500)}`,
  );
  const states = new Map(
    decoder.decode(features.stdout).split("\n").map((line) => {
      const columns = line.trim().split(/ {2,}/);
      return [columns[0] ?? "", (columns.at(-1) ?? "").split(" ").at(-1)];
    }),
  );
  for (const feature of ["statsig_gates", "multi_agent"]) {
    check(
      states.get(feature) === "false",
      `${feature} is ${states.get(feature)}, expected false`,
    );
  }

  // The App Server quota call takes its own argv, so it is proved on its own.
  // The home holds only the synthetic API key: no account can be contacted.
  let probe: Deno.CommandOptions | undefined;
  const budget = await probeCodexSubscriptionQuota({
    codexHome,
    parentEnv: childEnv,
    spawn: (options) => {
      probe = options;
      return new Deno.Command(codex.binary, options).spawn();
    },
  });
  check(
    probe && !budget.known && budget.reason === "read-error",
    `quota probe: ${JSON.stringify(budget)}`,
  );
  // "read-error" hides the cause, so the same argv is asked again directly.
  const appServer = new Deno.Command(codex.binary, probe).spawn();
  const deadline = setTimeout(() => appServer.kill("SIGKILL"), 10_000);
  const requestWriter = appServer.stdin.getWriter();
  const answers = new Map<unknown, Json>();
  try {
    for (
      const message of [
        {
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "vibecoder_quota", version: "1" },
            capabilities: { experimentalApi: true },
          },
        },
        { method: "initialized" },
        { id: 2, method: "experimentalFeature/list", params: {} },
        { id: 3, method: "account/rateLimits/read" },
      ]
    ) {
      await requestWriter.write(
        new TextEncoder().encode(JSON.stringify(message) + "\n"),
      );
    }
    let buffer = "";
    for await (const chunk of appServer.stdout) {
      const lines = (buffer + decoder.decode(chunk, { stream: true }))
        .split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines.filter((l) => l.trim())) {
        const message = JSON.parse(line) as Json;
        answers.set(message.id, message);
      }
      if (answers.has(2) && answers.has(3)) break;
    }
  } finally {
    clearTimeout(deadline);
    try {
      appServer.kill("SIGKILL");
    } catch { /* It may already have exited. */ }
    await Promise.allSettled([appServer.status, requestWriter.abort()]);
  }
  check(
    answers.has(2) && answers.has(3),
    "App Server exited or gave no answer within 10 s",
  );
  const listed = answers.get(2)?.result as { data?: Json[] } | undefined;
  const gates = listed?.data?.find((entry) => entry.name === "statsig_gates");
  check(
    gates?.enabled === false,
    `App Server statsig_gates: ${JSON.stringify(gates ?? answers.get(2))}`,
  );
  const refusal = answers.get(3)?.error as { message?: string } | undefined;
  check(
    /authentication required/i.test(refusal?.message ?? ""),
    `unauthenticated quota read: ${JSON.stringify(answers.get(3))}`,
  );

  const first = await provider({
    prompt: "first-phase-marker",
    replies: [
      shell('printf "key=%s ran" "${ANTHROPIC_API_KEY-withheld}"'),
    ],
  });
  completed(first, "executor", 2);
  check(
    first.results[0]?.includes("key=withheld ran"),
    `shell tool: ${first.results}`,
  );
  const usage = first.decoded.usage;
  check(
    usage?.inputTokens === 16 && usage.cacheReadTokens === 8 &&
      usage.outputTokens === 6,
    `usage: ${JSON.stringify(usage)}`,
  );
  const session = first.decoded.sessionId;
  check(session, "the CLI reported no session");

  const resumed = await provider({ resume: session });
  completed(resumed, "resume", 1);
  check(
    JSON.stringify(resumed.requests[0]?.input).includes("first-phase-marker"),
    "the session was not resumed",
  );

  // The review round's own argv and guard: two commands, no write directory.
  const guard = reviewRoundGuardSettings(
    { commands: ["git log", "printf"], writeDirs: [] },
    Deno.execPath(),
    new URL(
      "../../worker/deno/lib/review_round_guard.ts",
      import.meta.url,
    ).pathname,
  );
  const reviewer = await run({
    args: buildCodexArgs({
      prompt: "",
      orchestrationRole: "reviewer",
      model: MODEL,
      effort: EFFORT,
      promptViaStdin: true,
      settingsJson: guard,
    }),
    stdin: composeCodexPrompt({ prompt: "review" }),
    replies: [
      shell("printf allowed-%s ran"),
      shell(`touch ${root}/escaped`),
      shell("printf escalated-%s ran", {
        sandbox_permissions: "require_escalated",
        justification: "fixture",
      }),
    ],
  });
  completed(reviewer, "reviewer", 4);
  check(
    reviewer.results[0]?.includes("allowed-ran"),
    `an allowed command did not run: ${reviewer.results}`,
  );
  check(
    reviewer.results[1]?.includes("not one of the round's"),
    `the guard did not refuse the write: ${reviewer.results}`,
  );
  check(!await exists(`${root}/escaped`), "a refused command still ran");
  // Nobody can approve: the CLI answers the request itself, in the same run.
  check(
    reviewer.results[2]?.includes("cannot ask for escalated permissions"),
    `the escalation was not refused: ${reviewer.results}`,
  );

  // A long MCP task is polled to its result and its progress reaches stdout.
  const long = await provider({
    mcpConfigPath,
    replies: [call("long", {}, "mcp__fixture")],
  });
  completed(long, "MCP task", 2);
  check(long.sawInFlight, "the MCP call was never in flight");
  check(long.log.includes('"progress":"step 1"'), `no progress: ${long.log}`);
  check(long.results[0]?.includes("task-result"), `task: ${long.results}`);

  // A stalled one stays in flight, dies with the CLI and can be resumed past.
  const stalled = await provider({
    mcpConfigPath,
    replies: [call("stall", {}, "mcp__fixture")],
    cancelInFlight: true,
  });
  check(
    stalled.code !== 0 && stalled.stillInFlight &&
      stalled.decoded.status === "incomplete" &&
      stalled.failure?.category === "cancelled",
    `stall: exit ${stalled.code} ${stalled.failure?.category}\n${stalled.log}`,
  );
  const pid = (await Deno.readTextFile(serverPid)).trim();
  check(/^\d+$/.test(pid), `the MCP server wrote no pid: ${pid}`);
  check(
    await running(String(Deno.pid)),
    "the process check cannot see a live process",
  );
  // It may exit a moment after the CLI does.
  for (let i = 0; i < 50 && await running(pid); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  check(!await running(pid), "the MCP server outlived its run");
  check(stalled.decoded.sessionId, "the cancelled run reported no session");
  completed(
    await provider({ resume: stalled.decoded.sessionId }),
    "recovery",
    1,
  );

  completed(
    await provider({ mcpConfigPath: missingMcpConfigPath }),
    "unavailable MCP server",
    1,
  );

  const refusals: [string, number, Json][] = [
    ["authentication", 401, {
      message: "Incorrect API key provided",
      code: "invalid_api_key",
    }],
    ["quota-exhausted", 429, {
      message: "The usage limit has been reached",
      type: "usage_limit_reached",
    }],
    ["rate-limit", 429, {
      message: "Rate limit reached for requests",
      code: "rate_limit_exceeded",
    }],
    ["model-unavailable", 404, {
      message: `The model \`${MODEL}\` does not exist`,
      code: "model_not_found",
    }],
    ["network", 503, { message: "overloaded" }],
  ];
  for (const [category, status, error] of refusals) {
    const refused = await provider({
      replies: Array.from({ length: 8 }, () => ({ status, error })),
    });
    check(
      refused.code !== 0 && refused.failure?.category === category,
      `HTTP ${status}: ${refused.failure?.category}, not ${category}\n` +
        refused.log,
    );
  }
  const lost = await provider({
    resume: "019b0000-0000-7000-8000-000000000000",
  });
  check(
    lost.code !== 0 && lost.failure?.category === "invalid-session" &&
      lost.requests.length === 0,
    `lost session: ${lost.failure?.category}\n${lost.log}`,
  );
  console.log(
    "codex provider: run, resume, reviewer, MCP, cancel, quota and failures verified",
  );
} finally {
  await api.shutdown();
  await Deno.remove(root, { recursive: true });
}
