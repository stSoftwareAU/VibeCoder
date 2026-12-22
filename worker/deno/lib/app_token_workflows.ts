/**
 * Workflows the operator selected for GitHub App authentication (Issue #5861).
 *
 * `app_token_workflows` in `.config.json` maps an exact workflow path to the way
 * it gets its App token:
 *
 *     {"owner/repo/.github/workflows/cargo-upgrade.yml": "federated"}
 *
 * Nothing is selected by default, so every repository keeps the template it has
 * until the App and its trust policy exist. Selecting a workflow changes what
 * setup recommends; it never touches the App, its policies or a secret.
 */

import {
  type AppCredentialPath,
  WORKFLOW_SPECS,
  type WorkflowSpec,
} from "./workflow_definitions.ts";

/** The `.config.json` key. */
export const APP_TOKEN_WORKFLOWS_KEY = "app_token_workflows";

/** GitHub allows a GitHub App this many trust policies (public preview). */
export const MAX_FEDERATED_WORKFLOWS = 10;

/** One selected workflow. */
export interface AppTokenWorkflow {
  /** `owner/repo`. */
  repo: string;
  /** Bare workflow filename. */
  filename: string;
  path: AppCredentialPath;
}

/** The exact run a federated workflow's trust policy must name. */
export interface FederatedTrustPolicy {
  repository: string;
  workflow: string;
  branch: string;
  events: string[];
}

const KEY_PATTERN = /^([\w.-]+\/[\w.-]+)\/\.github\/workflows\/([\w.-]+)$/;

/** The specs that have an App-token template. */
function eligibleSpecs(): WorkflowSpec[] {
  return WORKFLOW_SPECS.filter((spec) => spec.appTokenTemplates !== undefined);
}

/**
 * Read `app_token_workflows`.
 *
 * @throws Error naming the entry that is wrong. A mistyped entry would
 *   otherwise leave a workflow on the organisation PAT with nothing said.
 */
export function parseAppTokenWorkflows(raw: unknown): AppTokenWorkflow[] {
  if (raw === undefined) return [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      `${APP_TOKEN_WORKFLOWS_KEY}: expected an object of workflow path to "federated" or "environment"`,
    );
  }
  const eligible = eligibleSpecs().map((spec) => spec.suggestedFilename);
  const selected: AppTokenWorkflow[] = [];
  for (const [key, path] of Object.entries(raw)) {
    const match = key.match(KEY_PATTERN);
    if (!match) {
      throw new Error(
        `${APP_TOKEN_WORKFLOWS_KEY}: expected owner/repo/.github/workflows/<file>, got ${
          JSON.stringify(key)
        }`,
      );
    }
    const [, repo, filename] = match as unknown as [string, string, string];
    if (!eligible.includes(filename)) {
      throw new Error(
        `${APP_TOKEN_WORKFLOWS_KEY}: ${filename} has no App-token template (eligible: ${
          eligible.join(", ")
        })`,
      );
    }
    if (path !== "federated" && path !== "environment") {
      throw new Error(
        `${APP_TOKEN_WORKFLOWS_KEY}: ${key} must be "federated" or "environment", got ${
          JSON.stringify(path)
        }`,
      );
    }
    selected.push({ repo, filename, path });
  }
  const federated = selected.filter((entry) => entry.path === "federated");
  if (federated.length > MAX_FEDERATED_WORKFLOWS) {
    throw new Error(
      `${APP_TOKEN_WORKFLOWS_KEY}: ${federated.length} federated workflows, but a GitHub App holds at most ${MAX_FEDERATED_WORKFLOWS} trust policies`,
    );
  }
  return selected;
}

/** The path the operator selected for this repository's workflow, if any. */
export function selectedAppPath(
  repo: string,
  filename: string,
  selected: readonly AppTokenWorkflow[],
): AppCredentialPath | undefined {
  return selected.find((entry) =>
    entry.filename === filename &&
    entry.repo.toLowerCase() === repo.toLowerCase()
  )?.path;
}

/** The spec with its App-token template in place, when the operator chose one. */
export function specForRepo(
  repo: string,
  spec: WorkflowSpec,
  selected: readonly AppTokenWorkflow[],
): WorkflowSpec {
  const path = selectedAppPath(repo, spec.suggestedFilename, selected);
  return path && spec.appTokenTemplates
    ? { ...spec, template: spec.appTokenTemplates[path] }
    : spec;
}

/** The trust policy a federated workflow needs. */
export function federatedTrustPolicy(
  repo: string,
  spec: WorkflowSpec,
  defaultBranch: string,
): FederatedTrustPolicy {
  return {
    repository: repo,
    workflow: `.github/workflows/${spec.suggestedFilename}`,
    branch: defaultBranch,
    events: [...spec.triggers],
  };
}

/** What the operator must have in place before a selected workflow can run. */
export function appTokenPrerequisites(
  repo: string,
  spec: WorkflowSpec,
  path: AppCredentialPath,
  defaultBranch: string,
): string {
  const policy = federatedTrustPolicy(repo, spec, defaultBranch);
  const credential = path === "federated"
    ? `- One trust policy on that App, matching exactly this run and nothing wider:
  - Repository: \`${policy.repository}\`
  - Workflow: \`${policy.workflow}\`
  - Branch: \`${policy.branch}\`
  - Events: ${policy.events.map((event) => `\`${event}\``).join(", ")}
- No private key and no personal access token for this workflow.`
    : `- The \`production\` Environment, limited to \`${defaultBranch}\`, holding the App's key as \`DEPENDENCY_UPDATE_APP_PRIVATE_KEY\`. Do not store it as a repository or organisation secret.`;
  return `### Before merging

An administrator must have set up:

- A GitHub App installed on this repository, with **Contents** and **Pull requests** write access and nothing more.
${credential}
- The \`DEPENDENCY_UPDATE_APP_CLIENT_ID\` variable, holding that App's client ID.

If any of these is missing the workflow fails. It does not fall back to another token.`;
}

/** Reads a repository's default branch through the caller's `gh` runner. */
export async function readDefaultBranch(
  repo: string,
  runner: (cmd: string[]) => Promise<
    { success: boolean; stdout: string; stderr: string }
  >,
): Promise<string> {
  const result = await runner([
    "gh",
    "api",
    `repos/${repo}`,
    "--jq",
    ".default_branch",
  ]);
  const branch = result.stdout.trim();
  if (!result.success || branch === "") {
    throw new Error(
      `Could not read the default branch of ${repo}: ${result.stderr.trim()}`,
    );
  }
  return branch;
}

/** Why a selected workflow is not yet on its App token, or `undefined`. */
export function appTokenGap(
  rawContent: string,
  prTokens: readonly unknown[],
  path: AppCredentialPath,
): string | undefined {
  if (
    /secrets\.(?:ACTIONS_PUSH|GITHUB_TOKEN)\b|github\.token\b/.test(rawContent)
  ) {
    return "it still reads `ACTIONS_PUSH` or `GITHUB_TOKEN`, so a refused App token could be replaced by another login";
  }
  if (
    prTokens.length === 0 ||
    !prTokens.every((token) =>
      typeof token === "string" &&
      /^\$\{\{\s*steps\.[\w-]+\.outputs\.token\s*\}\}$/.test(token)
    )
  ) {
    return "its pull request step does not use the App token alone";
  }
  if (path === "federated" && /^\s*private-key:/m.test(rawContent)) {
    return "it was selected for federation but still uses a private key";
  }
  return undefined;
}
