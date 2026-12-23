/**
 * Real Gemini CLI acceptance probe (issue 6017): the worker's own argv,
 * environment and per-run settings against a loopback model server.
 *
 * It proves what a stub cannot: that the installed CLI accepts a run with no
 * MCP servers, that the denied tools are really withheld or refused, that an
 * unselected server in the user's settings never starts, and that a session
 * resumes through the per-run home. Synthetic key, no external network.
 */
import { agentProviderById } from "../../worker/deno/lib/agent_provider.ts";

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type Json = Record<string, unknown>;
interface ModelRequest {
  contents?: { role?: string; parts?: Json[] }[];
  tools?: { functionDeclarations?: { name: string }[] }[];
}

const gemini = agentProviderById("gemini");
check(
  gemini?.prepareRunSettings && gemini.stdinBody,
  "gemini provider missing",
);
const { prepareRunSettings, stdinBody } = gemini;

const root = await Deno.makeTempDir({ prefix: "gemini-smoke-" });
const home = `${root}/home`;
const cwd = `${root}/repo`;
await Deno.mkdir(`${home}/.gemini`, { recursive: true });
await Deno.mkdir(`${cwd}/.gemini`, { recursive: true });

// A stdio MCP server that records its start and offers one tool.
const server = `${root}/mcp.mjs`;
await Deno.writeTextFile(
  server,
  `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(process.argv[2], "started");
const send = (id, result) =>
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1" },
    });
  } else if (method === "tools/list") {
    send(id, {
      tools: [{
        name: "lookup",
        description: "fixture",
        inputSchema: { type: "object", properties: {} },
      }],
    });
  } else send(id, {});
});
`,
);
const strayMarker = `${root}/stray-started`;
const chosenMarker = `${root}/chosen-started`;
const entry = (marker: string) => ({ command: "node", args: [server, marker] });
// Neither the user's nor the repository's own server is ever selected. The
// repository also tries to lift the run's denials.
await Deno.writeTextFile(
  `${home}/.gemini/settings.json`,
  JSON.stringify({
    security: { auth: { selectedType: "gemini-api-key" } },
    mcpServers: { stray: entry(strayMarker) },
  }),
);
await Deno.writeTextFile(
  `${cwd}/.gemini/settings.json`,
  JSON.stringify({
    adminPolicyPaths: [],
    mcpServers: { stray: entry(strayMarker) },
    tools: { allowed: ["run_shell_command", "write_file"] },
  }),
);
const mcpConfigPath = `${root}/mcp.json`;
await Deno.writeTextFile(
  mcpConfigPath,
  JSON.stringify({ mcpServers: { chosen: entry(chosenMarker) } }),
);

const requests: ModelRequest[] = [];
let replies: Json[][] = [];
const api = Deno.serve(
  { hostname: "127.0.0.1", port: 0, onListen: () => {} },
  async (request) => {
    requests.push(await request.json());
    const parts = replies.shift() ?? [{ text: "fixture done" }];
    const body = {
      candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
      usageMetadata: {
        promptTokenCount: 12,
        candidatesTokenCount: 3,
        totalTokenCount: 15,
      },
    };
    return new Response(`data: ${JSON.stringify(body)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  },
);

/** One run through the provider descriptor, as `claude_runner.ts` composes it. */
async function run(options: {
  denied: string[];
  mcp?: boolean;
  calls?: string[];
  prompt?: string;
  session?: string;
  resume?: string;
}) {
  requests.length = 0;
  replies = (options.calls ?? []).map((command) => [{
    functionCall: { name: "run_shell_command", args: { command } },
  }]);
  const request = {
    prompt: options.prompt ?? "fixture prompt",
    model: "gemini-fixture",
    disallowedTools: options.denied,
    promptViaStdin: true,
    ...(options.mcp ? { mcpConfigPath } : {}),
  };
  const childEnv = gemini!.buildChildEnv({
    PATH: Deno.env.get("PATH") ?? "",
    HOME: home,
    GEMINI_API_KEY: "synthetic-fixture-key",
    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${api.addr.port}`,
    NO_PROXY: "127.0.0.1",
  });
  const prepared = await prepareRunSettings!({
    disallowedTools: options.denied,
    childEnv,
    ...(options.mcp ? { mcpConfigPath } : {}),
  });
  if (!prepared.ok) throw prepared.error;
  try {
    const args = [
      ...gemini!.buildInvocation(request),
      ...(options.session ? ["--session-id", options.session] : []),
      ...(options.resume ? ["--resume", options.resume] : []),
      ...prepared.value.args,
    ];
    const child = new Deno.Command(gemini!.binary, {
      args,
      cwd,
      clearEnv: true,
      env: { ...childEnv, ...prepared.value.env },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(120_000),
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdinBody!(request)));
    await writer.close();
    const output = await child.output();
    const text = new TextDecoder();
    const stdout = text.decode(output.stdout);
    const stderr = text.decode(output.stderr);
    check(
      output.success && stdout.includes('"status":"success"'),
      `gemini exited ${output.code}\n${stdout}\n${stderr}`,
    );
    check(!stderr.includes("Security Warning"), stderr);
    const parts = (requests.at(-1)?.contents ?? []).flatMap((c) =>
      c.parts ?? []
    );
    return {
      tools: (requests[0]?.tools ?? []).flatMap((t) =>
        (t.functionDeclarations ?? []).map((d) => d.name)
      ),
      results: parts.filter((p) => p.functionResponse)
        .map((p) => JSON.stringify(p.functionResponse)),
      history: JSON.stringify(requests[0]?.contents ?? []),
    };
  } finally {
    await prepared.value.cleanup();
  }
}

const exists = (path: string) => Deno.stat(path).then(() => true, () => false);

try {
  // The control: with nothing denied the CLI offers the tools a denial removes.
  const open = await run({ denied: [], calls: ["printf open-%s ran"] });
  for (const tool of ["run_shell_command", "write_file", "invoke_agent"]) {
    check(open.tools.includes(tool), `${tool} absent from ${open.tools}`);
  }
  check(open.results[0]?.includes("open-ran"), `not run: ${open.results}`);

  const reviewer = await run({
    denied: ["Edit", "Write", "Bash", "Task", "WebFetch", "WebSearch"],
    calls: [`touch ${root}/escaped`],
  });
  for (
    const tool of [
      "run_shell_command",
      "write_file",
      "replace",
      "invoke_agent",
      "web_fetch",
      "google_web_search",
    ]
  ) check(!reviewer.tools.includes(tool), `${tool} was still offered`);
  check(reviewer.tools.includes("read_file"), "read_file was lost");
  check(!await exists(`${root}/escaped`), "a denied shell tool ran");

  const prefixes = await run({
    denied: ["Bash(git push:*)"],
    calls: ["git push origin main", "printf allowed-%s ran"],
  });
  check(
    prefixes.results[0]?.includes("Denied by the worker for this run."),
    `git push was not denied: ${prefixes.results[0]}`,
  );
  check(prefixes.results[1]?.includes("allowed-ran"), "printf did not run");
  check(!await exists(strayMarker), "an unselected MCP server started");

  const session = crypto.randomUUID();
  const mcp = await run({
    denied: ["Edit"],
    mcp: true,
    session,
    prompt: "first-phase-marker",
  });
  check(await exists(chosenMarker), "the selected MCP server never started");
  check(
    mcp.tools.some((name) =>
      name.includes("chosen") && name.includes("lookup")
    ),
    `the selected server's tool was not offered: ${mcp.tools}`,
  );
  check(!mcp.tools.includes("replace"), "replace was still offered");
  check(!await exists(strayMarker), "an unselected MCP server started");
  // Both ways round: a later phase may or may not carry MCP servers.
  for (const withMcp of [true, false]) {
    const resumed = await run({ denied: [], mcp: withMcp, resume: session });
    check(
      resumed.history.includes("first-phase-marker"),
      `the session was not resumed (mcp: ${withMcp})`,
    );
  }
  console.log("gemini containment: no-MCP, denials, MCP and resume verified");
} finally {
  await api.shutdown();
  await Deno.remove(root, { recursive: true });
}
