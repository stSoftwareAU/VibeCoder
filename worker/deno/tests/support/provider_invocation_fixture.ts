/** Synthetic provider access and state; no process-global environment changes. */
import { resolveAgentProvider } from "../../lib/agent_provider.ts";
import { prepareProviderInvocation } from "../../lib/provider_invocation.ts";

export async function providerInvocationFixture() {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "provider-invocation-5973-" }),
  );
  const parent: Record<string, string> = {
    HOME: `${dir}/home`,
    WORK_DIR: `${dir}/work`,
    PATH: "/usr/bin:/bin",
    VIBE_IMAGE_AGENT_PROVIDERS: "claude,codex,gemini,deepseek",
    CLAUDE_CODE_OAUTH_TOKEN: "synthetic-selected-claude",
    OPENAI_API_KEY: "synthetic-selected-codex",
    GEMINI_API_KEY: "synthetic-selected-gemini",
    DEEPSEEK_API_KEY: "synthetic-selected-deepseek",
  };
  for (const path of [parent.HOME!, parent.WORK_DIR!]) await Deno.mkdir(path);
  const env = (name: string) => parent[name];
  return {
    dir,
    parent,
    env,
    async prepare(id: string, sessionId?: string) {
      const provider = resolveAgentProvider(id);
      const child = provider.buildChildEnv(parent);
      const invocation = await prepareProviderInvocation({
        provider,
        childEnv: child,
        env,
        workDir: parent.WORK_DIR!,
        cwd: parent.WORK_DIR!,
        sessionId,
      });
      const config = child.CLAUDE_CONFIG_DIR ?? child.CODEX_HOME ??
        child.GEMINI_CLI_HOME;
      return { child, invocation, config: config! };
    },
    cleanup: () => Deno.remove(dir, { recursive: true }),
  };
}
