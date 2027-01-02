/**
 * GitHub App authentication command for the Vibe Coder worker.
 *
 * Issue #959: Provides GitHub App token operations callable from shell
 * via the Deno CLI (`deno run mod.ts <command>`). Supports sub-operations:
 *   - ensure-token: Generate/refresh an App installation token (outputs to stdout)
 *   - check-auth: Validate that App token generation works
 *   - readiness: Report whether the host can run in managed mode (Issue #6566)
 *
 * With `github_app_required` the role-capped managed credential is used and an
 * incomplete configuration is a failure.
 *
 * Uses Australian English spelling throughout (authorisation, behaviour, etc.)
 */

import type { Command, CommandResult, WorkerConfig } from "../types.ts";
import { type EnvLookup, processEnvLookup } from "../lib/env_lookup.ts";
import {
  ensureValidToken,
  type FetchFn,
  GITHUB_APP_REQUIRED_ENV,
  isGitHubAppConfigured,
  isGitHubAppRequired,
  resetTokenCache,
} from "../lib/github_app_auth.ts";
import { mintManagedCoordinatorToken } from "../lib/managed_credential.ts";
import { managedCredentialHealthFile } from "../lib/managed_credential_health.ts";
import {
  checkManagedCredentialReadiness,
  type ManagedReadinessReport,
} from "../lib/managed_credential_readiness.ts";
import { expandHome } from "../lib/service_account_env.ts";

/** Data returned by the github-app-auth command. */
interface GitHubAppAuthData {
  configured: boolean;
  token?: string;
  valid?: boolean;
  /** Whether the host runs in managed mode (readiness only). */
  managed?: boolean;
  report?: ManagedReadinessReport;
  message: string;
}

/** Injectable effects, so tests need not touch the process. */
export interface GitHubAppAuthDeps {
  env?: EnvLookup;
  fetchFn?: FetchFn;
}

interface AppSettings {
  appId: string;
  installationId: string;
  privateKeyPath: string;
  claimAssignee: string;
}

/** Run the readiness check against the loaded configuration. */
function readinessOf(
  app: AppSettings,
  config: WorkerConfig,
  fetchFn: FetchFn | undefined,
): Promise<ManagedReadinessReport> {
  return checkManagedCredentialReadiness({
    app,
    repositories: [
      ...(config.repos ?? []),
      ...(config.requiredGithubApp?.coordinationRepositories ?? []),
    ],
    serviceAccounts: config.serviceAccounts ?? [],
    ...(config.workDir
      ? { healthFile: managedCredentialHealthFile(config.workDir) }
      : {}),
    fetchFn,
  });
}

/** Why a report is not ready: errors, then the checks that could not run. */
const causesOf = (report: ManagedReadinessReport): string =>
  [...report.errors, ...report.unverified].join("; ");

function readinessResult(
  report: ManagedReadinessReport,
  managed: boolean,
): CommandResult<GitHubAppAuthData> {
  const message = report.ready
    ? `GITHUB_APP_READY (managed=${managed}, ${report.warnings.length} warning(s))`
    : `GITHUB_APP_NOT_READY (managed=${managed}): ${causesOf(report)}`;
  return {
    success: report.ready,
    message,
    data: { configured: true, managed, valid: report.ready, report, message },
  };
}

function failure(
  prefix: string,
  error: unknown,
): CommandResult<GitHubAppAuthData> {
  const msg = error instanceof Error ? error.message : String(error);
  return {
    success: false,
    message: `${prefix}: ${msg}`,
    data: { configured: true, valid: false, message: msg },
  };
}

function tokenResult(token: string): CommandResult<GitHubAppAuthData> {
  return {
    success: true,
    message: token,
    data: {
      configured: true,
      token,
      valid: true,
      message: "Token generated successfully",
    },
  };
}

const VALID_RESULT: CommandResult<GitHubAppAuthData> = {
  success: true,
  message: "GITHUB_APP_AUTH_VALID",
  data: {
    configured: true,
    valid: true,
    message: "GitHub App authentication is valid",
  },
};

/**
 * GitHub App auth command.
 *
 * Args:
 *   --operation <string>   Operation: ensure-token, check-auth, readiness
 *   --app-id <string>      GitHub App ID (falls back to GITHUB_APP_ID env var)
 *   --installation-id <string>  Installation ID (falls back to GITHUB_APP_INSTALLATION_ID env var)
 *   --private-key-path <string> Private key path (falls back to GITHUB_APP_PRIVATE_KEY_PATH env var)
 *   --claim-assignee <string>   Claim account, to check before switching to managed mode
 */
export function createGithubAppAuthCommand(
  deps: GitHubAppAuthDeps = {},
): Command {
  const env = deps.env ?? processEnvLookup;
  const { fetchFn } = deps;

  return {
    name: "github-app-auth",
    description: "GitHub App authentication token management",

    async execute(
      args: Record<string, unknown>,
      config: WorkerConfig,
    ): Promise<CommandResult<GitHubAppAuthData>> {
      const operation = String(args["operation"] ?? "check-auth");
      const required = config?.requiredGithubApp;
      const managed = required !== undefined || isGitHubAppRequired(env);

      const setting = (
        arg: string,
        configured: string | undefined,
        name: string,
      ) => String(args[arg] ?? configured ?? env(name) ?? "");
      const keyPath = setting(
        "private-key-path",
        required?.privateKeyPath,
        "GITHUB_APP_PRIVATE_KEY_PATH",
      );
      const app: AppSettings = {
        appId: setting("app-id", required?.appId, "GITHUB_APP_ID"),
        installationId: setting(
          "installation-id",
          required?.installationId,
          "GITHUB_APP_INSTALLATION_ID",
        ),
        privateKeyPath: expandHome(keyPath, env("HOME") ?? ""),
        claimAssignee: String(
          args["claim-assignee"] ?? required?.claimAssignee ?? "",
        ),
      };
      const configured = isGitHubAppConfigured(app);

      if (operation === "readiness") {
        if (!managed && !configured) {
          const message =
            "github_app_required is not set and no App is configured: pass --app-id, --installation-id, --private-key-path and --claim-assignee to check before switching";
          return {
            success: false,
            message,
            data: { configured: false, managed, message },
          };
        }
        return readinessResult(
          await readinessOf(app, config, fetchFn),
          managed,
        );
      }

      if (!configured) {
        return {
          success: !managed,
          message: "GITHUB_APP_NOT_CONFIGURED",
          data: {
            configured: false,
            message: "GitHub App authentication is not configured",
          },
        };
      }

      const values: Record<string, string> = {
        GITHUB_APP_ID: app.appId,
        GITHUB_APP_INSTALLATION_ID: app.installationId,
        GITHUB_APP_PRIVATE_KEY_PATH: app.privateKeyPath,
        [GITHUB_APP_REQUIRED_ENV]: "true",
      };
      const mintManaged = () =>
        mintManagedCoordinatorToken(
          (name) => values[name] ?? env(name),
          null,
          { fetchFn },
        );
      const mintUnmanaged = () =>
        ensureValidToken(
          app.appId,
          app.installationId,
          app.privateKeyPath,
          fetchFn,
        );

      switch (operation) {
        case "ensure-token": {
          try {
            return tokenResult(
              await (managed ? mintManaged() : mintUnmanaged()),
            );
          } catch (error: unknown) {
            return failure("GITHUB_APP_TOKEN_FAILED", error);
          }
        }

        case "check-auth": {
          try {
            if (managed) {
              // Readiness talks to GitHub afresh; the managed cache is left
              // alone, as resetting it would also drop the policy.
              const report = await readinessOf(app, config, fetchFn);
              if (!report.ready) {
                return failure(
                  "GITHUB_APP_AUTH_FAILED",
                  new Error(causesOf(report)),
                );
              }
              await mintManaged();
            } else {
              // Reset cache to force a fresh token generation for validation
              resetTokenCache();
              await mintUnmanaged();
            }
            return VALID_RESULT;
          } catch (error: unknown) {
            return failure("GITHUB_APP_AUTH_FAILED", error);
          }
        }

        default:
          return {
            success: false,
            message: `Unknown github-app-auth operation: ${operation}`,
          };
      }
    },
  };
}

export const githubAppAuthCommand: Command = createGithubAppAuthCommand();
