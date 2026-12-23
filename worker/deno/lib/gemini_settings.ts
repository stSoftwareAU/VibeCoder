/**
 * Gemini's per-run containment and MCP servers (Issue #5341).
 *
 * The Gemini CLI skips a system settings file unless root owns it and every
 * parent directory ("Security Warning: Skipping system settings file"), which
 * a worker running as the agent user cannot provide. The run's controls
 * therefore use channels the CLI accepts from an unprivileged owner (Issue
 * #6017):
 *
 * - **Denied tools** are deny rules in a policy file, passed as
 *   `--admin-policy`. That is the CLI's highest policy tier, and argv beats
 *   every settings file, so neither `--approval-mode yolo` nor a repository's
 *   own `.gemini/settings.json` can lift a denial. A whole-tool rule also
 *   removes the tool from what the model is offered. A denial with no mapping,
 *   or a file that cannot be written, refuses the spawn (`claude_runner.ts`).
 * - **MCP servers** (Issue #5343) are user settings in a per-run
 *   `GEMINI_CLI_HOME` whose other entries link to the real home, so the login
 *   and the saved sessions stay where they are. `--allowed-mcp-server-names`
 *   in `gemini_executor.ts` restricts which servers load.
 *
 * A `Bash(<prefix>:*)` denial becomes a `commandPrefix` rule (PR #5524 review).
 * The Policy Engine denies a shell command whose text starts with the prefix
 * and then a space, a quote or its end, including a sub-command of `a && b` and
 * the body of `bash -c '...'`, so it reads as Claude's `Bash(<prefix>:*)` does.
 * It does not look through an environment assignment before the command
 * (`FOO=1 cargo build`).
 *
 * The builders are pure; the writer is the only part that touches the disk.
 *
 * Australian English spelling throughout (behaviour, organisation, honour).
 */

import type { AgentRunSettings, ToolDenials } from "./agent_provider.ts";
import type { EnvLookup } from "./env_lookup.ts";
import { GEMINI_CLI_HOME_ENV_VAR } from "./gemini_auth.ts";
import { readMcpServerEntries, SAFE_MCP_NAME } from "./mcp_server_entries.ts";
import type { Result } from "../types.ts";

/**
 * The Gemini CLI tool each mapped denial denies (v0.74.1 `tool-names.ts` and
 * `definitions/base-declarations.ts`).
 *
 * `WebFetch` and `WebSearch` are mapped because the existing deny lists
 * (summarise, closure verdict, drift check) carry them and Gemini has the
 * equivalent tools, `web_fetch` and `google_web_search`.
 *
 * `EnterPlanMode` and `ExitPlanMode` are not in the issue's list, but the
 * runner denies them by default and the Quorum judge relies on that, so
 * refusing them would refuse every default Gemini run.
 */
const GEMINI_TOOL_FOR_DENIAL: ReadonlyMap<string, string> = new Map([
  ["Edit", "replace"],
  ["MultiEdit", "replace"],
  ["Write", "write_file"],
  ["Bash", "run_shell_command"],
  ["WebFetch", "web_fetch"],
  ["WebSearch", "google_web_search"],
  ["EnterPlanMode", "enter_plan_mode"],
  ["ExitPlanMode", "exit_plan_mode"],
  ["Task", "invoke_agent"],
  ["Agent", "invoke_agent"],
]);

/** The Gemini CLI's shell tool, which a command-prefix denial applies to. */
const GEMINI_SHELL_TOOL = "run_shell_command";

/**
 * A denial of one shell command prefix: `Bash(git push:*)`. The prefix is
 * written into a TOML string, so it is limited to what the allow-list below
 * admits; any other form of `Bash(...)` stays unmapped and refuses the run.
 */
const SHELL_PREFIX_DENIAL = /^Bash\((.+):\*\)$/;

/** Characters a command prefix may hold: a word, then words, flags and paths. */
const SHELL_PREFIX_SHAPE = /^[A-Za-z0-9_][A-Za-z0-9_./ -]*$/;

/** The prefix a `Bash(<prefix>:*)` denial names, or undefined when it is not one. */
function shellPrefixOf(tool: string): string | undefined {
  const prefix = SHELL_PREFIX_DENIAL.exec(tool)?.[1];
  if (prefix === undefined) return undefined;
  if (prefix !== prefix.trim() || !SHELL_PREFIX_SHAPE.test(prefix)) {
    return undefined;
  }
  return prefix;
}

/** One deny rule at the policy file's highest priority. */
function denyRule(match: string): string {
  return `[[rule]]
${match}
decision = "deny"
priority = 999
denyMessage = "Denied by the worker for this run."
`;
}

/** The deny rules for a run's whole tools and shell prefixes, as CLI policy. */
function buildDenyPolicy(
  tools: readonly string[],
  prefixes: readonly string[],
): string {
  // A JSON string is a valid TOML basic string for the allow-listed characters.
  const list = (items: readonly string[]) =>
    items.map((item) => JSON.stringify(item)).join(", ");
  const rules: string[] = [];
  if (tools.length > 0) rules.push(denyRule(`toolName = [${list(tools)}]`));
  if (prefixes.length > 0) {
    rules.push(denyRule(
      `toolName = ${JSON.stringify(GEMINI_SHELL_TOOL)}
commandPrefix = [${list(prefixes)}]`,
    ));
  }
  return rules.join("\n");
}

/**
 * Denials Gemini has no tool for: the CLI has no notebook tool, so a notebook
 * edit cannot happen and the denial is met without a setting.
 */
const NO_TOOL_DENIALS: ReadonlySet<string> = new Set(["NotebookEdit"]);

/**
 * Maps a list of denied tool names into Gemini's deny policy.
 *
 * Each mapped Gemini tool is denied once, in order of first appearance, and
 * every `Bash(<prefix>:*)` name joins one shell rule. `policy` is omitted when
 * nothing needs a rule. A name with no mapping (exact match only, or a
 * `Bash(...)` that is not a plain prefix) refuses the whole list, naming every
 * such tool.
 *
 * @param disallowedTools - Tool names the run denies, as the runner names them.
 * @returns The policy rules, or the refusal naming the unmapped tools.
 */
export function buildGeminiToolDenials(
  disallowedTools: readonly string[],
): ToolDenials {
  const tools: string[] = [];
  const unmapped: string[] = [];
  const prefixes: string[] = [];
  const addOnce = (list: string[], item: string) => {
    if (!list.includes(item)) list.push(item);
  };
  for (const denied of disallowedTools) {
    if (NO_TOOL_DENIALS.has(denied)) continue;
    const geminiTool = GEMINI_TOOL_FOR_DENIAL.get(denied);
    const prefix = geminiTool === undefined ? shellPrefixOf(denied) : undefined;
    if (geminiTool !== undefined) addOnce(tools, geminiTool);
    else if (prefix !== undefined) addOnce(prefixes, prefix);
    else addOnce(unmapped, denied);
  }
  if (unmapped.length > 0) {
    return {
      ok: false,
      refusal: {
        kind: "missing_tool_support",
        message: `gemini cannot enforce the denied tool(s) ${
          unmapped.join(", ")
        }: no Gemini CLI tool is mapped for them, and a denial is never left as prompt text only`,
      },
    };
  }
  return tools.length === 0 && prefixes.length === 0
    ? { ok: true }
    : { ok: true, policy: buildDenyPolicy(tools, prefixes) };
}

/** One stdio MCP server as the Gemini CLI's `mcpServers` setting takes it. */
export interface GeminiMcpServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/**
 * Maps the run's MCP config into Gemini's `mcpServers` setting (Issue #5343).
 *
 * A server without a `command` is skipped, since Gemini needs one to start a
 * stdio server. The command and args are those Codex receives. Only string
 * values under a safe name are kept in `env`; nothing else (such as
 * `alwaysLoad`) is copied. `Object.fromEntries` keeps a name such as
 * `__proto__` as an own key rather than setting a prototype.
 *
 * @param configJson - The contents of the `--mcp-config` file.
 * @returns The servers keyed by name; empty when none is usable.
 */
export function buildGeminiMcpServers(
  configJson: string,
): Record<string, GeminiMcpServer> {
  const pairs: [string, GeminiMcpServer][] = [];
  for (const entry of readMcpServerEntries(configJson)) {
    if (entry.command === undefined) continue;
    const server: GeminiMcpServer = { command: entry.command };
    if (entry.args !== undefined) server.args = entry.args;
    if (entry.env !== undefined) {
      const env: [string, string][] = [];
      for (const [key, value] of Object.entries(entry.env)) {
        if (!SAFE_MCP_NAME.test(key) || typeof value !== "string") continue;
        env.push([key, value]);
      }
      server.env = Object.fromEntries(env);
    }
    pairs.push([entry.name, server]);
  }
  return Object.fromEntries(pairs);
}

/**
 * Reads the run's MCP config into Gemini's `mcpServers` setting (Issue #5343).
 *
 * The one reader behind both the argv's `--allowed-mcp-server-names` and the
 * settings file's `mcpServers`, so the two carry the same servers and refuse
 * the same configs. A config that cannot be read, or yields no usable server,
 * is an error, as Codex's is.
 *
 * @param path - The run's `--mcp-config` file.
 * @returns The servers keyed by name, or why the run must be refused.
 */
export function readGeminiMcpServers(
  path: string,
): Result<Record<string, GeminiMcpServer>> {
  let json: string;
  try {
    json = Deno.readTextFileSync(path);
  } catch (error) {
    return {
      ok: false,
      error: new Error(
        `the Gemini MCP config at ${path} could not be read: ${
          causeOf(error)
        }; refusing to run without the requested MCP servers (Issue #5343)`,
      ),
    };
  }
  const servers = buildGeminiMcpServers(json);
  if (Object.keys(servers).length === 0) {
    return {
      ok: false,
      error: new Error(
        `the Gemini MCP config at ${path} produced no usable mcpServers ` +
          "entry; refusing to run without the requested MCP servers (Issue #5343)",
      ),
    };
  }
  return { ok: true, value: servers };
}

/** The cause of a thrown value, as a message. */
function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Removes a directory the writer made after a failed write. Returns the cause
 * when the removal also fails, so the caller can report it, or undefined when
 * the directory is gone.
 */
async function removeDirectory(dir: string): Promise<string | undefined> {
  try {
    await Deno.remove(dir, { recursive: true });
    return undefined;
  } catch (error) {
    return causeOf(error);
  }
}

/** Entries of `.gemini` the run's own home holds instead of linking. */
const RUN_OWNED_ENTRIES: ReadonlySet<string> = new Set([
  "settings.json",
  // The CLI renames this file into place, which would replace a link. It
  // rebuilds it from the ownership markers under `tmp` and `history`.
  "projects.json",
]);

/** The real home's user settings, or none when it has no settings file. */
async function readUserSettings(
  path: string,
): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await Deno.readTextFile(path));
    if (
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ) return parsed as Record<string, unknown>;
    throw new Error("not a JSON object");
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return {};
    throw new Error(`${path}: ${causeOf(error)}`);
  }
}

/**
 * Builds the run's private `GEMINI_CLI_HOME` under `dir` (Issue #6017).
 *
 * Its `.gemini/settings.json` is the real home's settings with `mcpServers`
 * replaced by the run's. Everything else in the real `.gemini` is linked, and
 * `tmp` and `history` are made first, so the login and the sessions a later
 * phase resumes live in the real home.
 */
async function writeRunHome(
  dir: string,
  realHome: string | undefined,
  mcpServers: Record<string, GeminiMcpServer>,
): Promise<string> {
  const home = `${dir}/home`;
  const runGemini = `${home}/.gemini`;
  await Deno.mkdir(runGemini, { recursive: true, mode: 0o700 });
  let settings: Record<string, unknown> = {};
  if (realHome) {
    const realGemini = `${realHome}/.gemini`;
    for (const name of ["tmp", "history"]) {
      await Deno.mkdir(`${realGemini}/${name}`, {
        recursive: true,
        mode: 0o700,
      });
    }
    for await (const entry of Deno.readDir(realGemini)) {
      if (RUN_OWNED_ENTRIES.has(entry.name)) continue;
      await Deno.symlink(
        `${realGemini}/${entry.name}`,
        `${runGemini}/${entry.name}`,
      );
    }
    settings = await readUserSettings(`${realGemini}/settings.json`);
  }
  await Deno.writeTextFile(
    `${runGemini}/settings.json`,
    `${JSON.stringify({ ...settings, mcpServers }, null, 2)}\n`,
    { mode: 0o600, createNew: true },
  );
  return home;
}

/**
 * Writes this run's policy and home into a fresh, owner-only directory.
 *
 * The directory is made under `TMPDIR` as the run's own environment lookup
 * reads it, or under the system temporary directory when that is absent or
 * empty. Any failure names the path and the cause, removes the directory and
 * refuses the spawn; so does an MCP config that cannot be read or yields no
 * usable server, as Codex's does.
 *
 * @param request - The denials to enforce, the environment lookup, the run's
 *   MCP config path, when it has one, and the child's environment, which names
 *   the real Gemini home.
 * @returns The arguments and environment that point the CLI at what was
 *   written, and a `cleanup` that removes it (safe to call twice).
 */
export async function writeGeminiRunSettings(request: {
  disallowedTools: readonly string[];
  env?: EnvLookup;
  mcpConfigPath?: string;
  childEnv?: Readonly<Record<string, string>>;
}): Promise<Result<AgentRunSettings>> {
  const denials = buildGeminiToolDenials(request.disallowedTools);
  if (!denials.ok) {
    return { ok: false, error: new Error(denials.refusal.message) };
  }
  let mcpServers: Record<string, GeminiMcpServer> | undefined;
  if (request.mcpConfigPath) {
    const servers = readGeminiMcpServers(request.mcpConfigPath);
    if (!servers.ok) return servers;
    mcpServers = servers.value;
  }

  const configuredRoot = (request.env?.("TMPDIR") ?? "").trim();
  const root = configuredRoot === "" ? undefined : configuredRoot;
  const refused = (where: string, cause: string): Result<never> => ({
    ok: false,
    error: new Error(
      `the Gemini run settings could not be written to ${where}: ${cause}; so the spawn is refused rather than leave its denied tools as prompt text only`,
    ),
  });

  let dir: string;
  try {
    // makeTempDir creates the directory owner-only (0700).
    dir = await Deno.makeTempDir({
      dir: root,
      prefix: "vibe-gemini-settings-",
    });
  } catch (error) {
    return refused(root ?? "the system temporary directory", causeOf(error));
  }

  const args: string[] = [];
  const env: Record<string, string> = {};
  try {
    if (denials.policy !== undefined) {
      const policyPath = `${dir}/deny.toml`;
      // The CLI splits the option's value on commas.
      if (policyPath.includes(",")) throw new Error("the path has a comma");
      await Deno.writeTextFile(policyPath, denials.policy, {
        mode: 0o600,
        createNew: true,
      });
      args.push("--admin-policy", policyPath);
    }
    if (mcpServers !== undefined) {
      env[GEMINI_CLI_HOME_ENV_VAR] = await writeRunHome(
        dir,
        request.childEnv?.[GEMINI_CLI_HOME_ENV_VAR] ?? request.childEnv?.HOME,
        mcpServers,
      );
    }
  } catch (error) {
    const removalFailure = await removeDirectory(dir);
    const removalNote = removalFailure === undefined
      ? ""
      : `; the directory ${dir} could not be removed either: ${removalFailure}`;
    return refused(dir, `${causeOf(error)}${removalNote}`);
  }

  const cleanup = async (): Promise<void> => {
    try {
      await Deno.remove(dir, { recursive: true });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  };
  return { ok: true, value: { args, env, cleanup } };
}
