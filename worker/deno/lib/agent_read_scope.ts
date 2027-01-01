/**
 * Which repositories a managed run's agent may read (Issue #6566).
 *
 * On a `github_app_required` host, read access outside the task repository must
 * be justified by declared dependencies: the read token covers the target and
 * the internal repositories it declares, transitively, that the App
 * installation includes. Manifests are read from each repository's default
 * branch on GitHub, never from a working tree the agent can write.
 *
 * The discovery uses its own installation-wide `contents`/`metadata` read
 * token, which stays in the worker, is never given to an agent and is revoked
 * before this returns.
 *
 * Uses Australian English throughout (behaviour, organisation, etc.).
 */

import {
  capRolePermissions,
  readAppInstallation,
  revokeInstallationToken,
} from "./agent_run_credential.ts";
import { REPO_SLUG_PATTERN } from "./repo_slug.ts";
import {
  declaredInternalDependencies,
  type RunCommand,
} from "./cross_repo_fix.ts";
import { listBabysitterRepositories } from "./fleet_babysitter_repositories.ts";
import {
  type FetchFn,
  getInstallationToken,
  GITHUB_API_HEADERS,
  githubApiError,
  githubApiRequest,
} from "./github_app_auth.ts";
import { redactSecrets } from "./secret_redaction.ts";

/** The most repositories one run may read; more is refused, never trimmed. */
export const MAX_AGENT_READ_REPOSITORIES = 100;

/** The permissions of the worker's discovery token. */
const DISCOVERY_PERMISSIONS: Readonly<Record<string, "read">> = {
  contents: "read",
  metadata: "read",
};

/**
 * The target followed by its declared internal dependencies (transitively,
 * sorted), limited to repositories in the installation.
 *
 * @throws Error when the target is not installed, the scope exceeds
 *   {@link MAX_AGENT_READ_REPOSITORIES}, or any read fails other than a
 *   manifest's 404: an outage must not read as "no dependencies".
 */
export async function resolveAgentReadRepositories(input: {
  appConfig: {
    appId: string;
    installationId: string;
    privateKeyPath: string;
  };
  repository: string;
  fetchFn?: FetchFn;
  warn?: (message: string) => void;
}): Promise<string[]> {
  const { appConfig, repository } = input;
  const fetchFn = input.fetchFn ?? globalThis.fetch;
  const warn = input.warn ?? ((message: string) => console.warn(message));
  if (!REPO_SLUG_PATTERN.test(repository)) {
    throw new Error(`'${repository}' is not an owner/repo slug`);
  }

  const { jwt, installed } = await readAppInstallation(appConfig, fetchFn);
  const { token } = await getInstallationToken(
    jwt,
    appConfig.installationId,
    fetchFn,
    undefined,
    capRolePermissions(DISCOVERY_PERMISSIONS, installed),
  );
  try {
    return await declaredScope(repository, token, fetchFn);
  } finally {
    // A failed revoke must not hide the outcome; the token expires anyway.
    try {
      await revokeInstallationToken(token, fetchFn);
    } catch (err) {
      const cause = err instanceof Error ? err.message : String(err);
      warn(
        `[SECURITY] [AGENT_GH_TOKEN_REVOKE_FAILED] could not revoke the dependency discovery token for ${repository}: ${
          redactSecrets(cause.split(token).join("<redacted token>"))
        }`,
      );
    }
  }
}

/** Walk the declared dependencies breadth-first with the discovery token. */
async function declaredScope(
  repository: string,
  token: string,
  fetchFn: FetchFn,
): Promise<string[]> {
  const get = (url: string, headers: HeadersInit): Promise<Response> =>
    githubApiRequest(fetchFn, url, { method: "GET", headers });

  // The listing lower-cases names, so GitHub's own casing is kept here.
  const canonical = new Map<string, string>();
  const listing: FetchFn = async (url, init) => {
    const response = await get(String(url), init?.headers ?? {});
    if (!response.ok) {
      throw githubApiError(
        `GitHub API returned ${response.status} listing the installation's repositories`,
        response,
        await response.text().catch(() => ""),
      );
    }
    const body = await response.clone().json();
    for (const repo of body?.repositories ?? []) {
      const name = repo?.full_name;
      if (typeof name === "string") canonical.set(name.toLowerCase(), name);
    }
    return response;
  };
  const installed = await listBabysitterRepositories(token, listing);

  const target = repository.toLowerCase();
  if (!installed.has(target)) {
    throw new Error(
      `the GitHub App installation does not include ${repository}`,
    );
  }

  const runner: RunCommand = async ([, , path = ""]) => {
    const url = `https://api.github.com/${
      path.split("/").map(encodeURIComponent).join("/")
    }`;
    const response = await get(url, {
      ...GITHUB_API_HEADERS,
      Accept: "application/vnd.github.raw",
      Authorization: `Bearer ${token}`,
    });
    if (response.status === 200) {
      return { success: true, stdout: await response.text(), stderr: "" };
    }
    const body = await response.text().catch(() => "");
    if (response.status === 404) {
      return { success: false, stdout: "", stderr: "Not Found" };
    }
    throw githubApiError(
      `GitHub API returned ${response.status} reading ${path}`,
      response,
      body,
    );
  };

  const seen = new Set([target]);
  const queue = [repository];
  for (let i = 0; i < queue.length; i++) {
    const { declared } = await declaredInternalDependencies(queue[i]!, runner);
    for (const dependency of declared) {
      const key = dependency.repo.toLowerCase();
      if (seen.has(key) || !installed.has(key)) continue;
      seen.add(key);
      if (seen.size > MAX_AGENT_READ_REPOSITORIES) {
        throw new Error(
          `${repository} declares more than ${MAX_AGENT_READ_REPOSITORIES} readable repositories`,
        );
      }
      queue.push(canonical.get(key) ?? dependency.repo);
    }
  }
  return [repository, ...queue.slice(1).sort()];
}
