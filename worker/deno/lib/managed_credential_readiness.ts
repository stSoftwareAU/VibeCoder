/**
 * Repeatable readiness check for the managed GitHub App credential
 * (Issue #6566). It changes nothing on GitHub: the one metadata-only token it
 * mints to list repositories is revoked before it returns.
 *
 * A check that could not run is never reported as a pass: a permanent cause
 * is an error, a transient one is listed as unverified.
 *
 * Uses Australian English throughout (behaviour, organisation, etc.).
 */

import type { WorkerConfig } from "../types.ts";
import {
  permissionLevelRank,
  readAppInstallation,
  revokeInstallationToken,
} from "./agent_run_credential.ts";
import { listBabysitterRepositories } from "./fleet_babysitter_repositories.ts";
import {
  type FetchFn,
  getGitHubAppBotLogin,
  getInstallationToken,
  type GitHubApiError,
  githubApiError,
} from "./github_app_auth.ts";
import { classifyCredentialFailure } from "./managed_credential.ts";
import {
  type CredentialHealthRecord,
  managedCredentialHealthFile,
  readCredentialHealth,
} from "./managed_credential_health.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { fetchWithTimeout } from "./subprocess_timeout.ts";

/** What the check needs to know about the host. */
export interface ManagedReadinessInput {
  app: {
    appId: string;
    installationId: string;
    privateKeyPath: string;
    claimAssignee: string;
  };
  /** Monitored and coordination repositories, `owner/repo`. */
  repositories: string[];
  serviceAccounts: string[];
  healthFile?: string;
  fetchFn?: FetchFn;
  statKey?: (
    path: string,
  ) => Promise<{ isFile: boolean; size: number; mode: number | null }>;
}

/** What the check found. `ready` means no errors and nothing unverified. */
export interface ManagedReadinessReport {
  ready: boolean;
  errors: string[];
  /** Checks that could not run because of a transient fault. */
  unverified: string[];
  warnings: string[];
  roles: {
    coordinator: { missing: string[] };
    coding: { missing: string[] };
    read: { missing: string[] };
  };
  repositories: { reachable: string[]; missing: string[] };
  /** The ledger's failing scopes. */
  lastHealth?: Record<string, CredentialHealthRecord>;
}

const WRITE_ROLE_NEEDS: Readonly<Record<string, "read" | "write">> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  metadata: "read",
};

const ROLE_NEEDS = {
  coordinator: WRITE_ROLE_NEEDS,
  coding: WRITE_ROLE_NEEDS,
  read: { contents: "read", metadata: "read", issues: "read" },
} as const;

/** Permissions the worker can run without, and what stops without each. */
const USEFUL: ReadonlyArray<[string, "read" | "write", string]> = [
  ["workflows", "write", "pushes that change .github/workflows are refused"],
  ["actions", "write", "cancelled CI runs cannot be re-run"],
  ["checks", "read", "check-run results cannot be read"],
  ["statuses", "read", "commit statuses cannot be read"],
];

function holds(granted: string | undefined, needed: string): boolean {
  return (permissionLevelRank(granted ?? "") ?? 0) >=
    (permissionLevelRank(needed) ?? Infinity);
}

/** One-line, redacted cause with any known secret text removed. */
function causeOf(err: unknown, secrets: string[] = []): string {
  let text = err instanceof Error ? err.message : String(err);
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join("<redacted token>");
  }
  return redactSecrets(text).replace(/\s+/g, " ").trim();
}

/** A fetch that remembers refusals, and where a failed check belongs. */
function observedFetch(inner: FetchFn) {
  let refusal: GitHubApiError | undefined;
  const fetchFn: FetchFn = async (input, init) => {
    const response = await inner(input, init);
    if (!response.ok) {
      refusal = githubApiError(
        `HTTP ${response.status}`,
        response,
        await response.clone().text(),
      );
    }
    return response;
  };
  /** The list a failure goes in; the HTTP status decides when there is one. */
  const listFor = (
    report: ManagedReadinessReport,
    err: unknown,
  ): string[] =>
    classifyCredentialFailure(refusal ?? err) === "transient"
      ? report.unverified
      : report.errors;
  return { fetchFn, listFor };
}

/** Check that a managed host can authenticate and reach what it must. */
export async function checkManagedCredentialReadiness(
  input: ManagedReadinessInput,
): Promise<ManagedReadinessReport> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const report: ManagedReadinessReport = {
    ready: false,
    errors,
    unverified: [],
    warnings,
    roles: {
      coordinator: { missing: [] },
      coding: { missing: [] },
      read: { missing: [] },
    },
    repositories: { reachable: [], missing: [] },
  };
  const { app } = input;

  for (
    const [name, value] of Object.entries({
      github_app_id: app.appId,
      github_app_installation_id: app.installationId,
      github_app_private_key_path: app.privateKeyPath,
      github_app_claim_assignee: app.claimAssignee,
    })
  ) {
    if (!value?.trim()) errors.push(`${name} is not set`);
  }

  const keyUsable = await checkKey(input, errors, warnings);
  const canSign = keyUsable && !!app.appId?.trim() &&
    !!app.installationId?.trim();
  if (!canSign) {
    errors.push(
      "not checked: installation, permissions, repository access and App login need a usable App ID, installation ID and private key",
    );
  } else {
    await checkInstallation(input, report);
    await checkLogin(input, report);
  }

  await readHealth(input, report);
  report.ready = errors.length === 0 && report.unverified.length === 0;
  return report;
}

/** Whether the key file can be used; records why not. */
async function checkKey(
  input: ManagedReadinessInput,
  errors: string[],
  warnings: string[],
): Promise<boolean> {
  const path = input.app.privateKeyPath;
  if (!path?.trim()) return false;
  try {
    const info = await (input.statKey ?? Deno.stat)(path);
    if (!info.isFile) {
      errors.push(`private key ${path} is not a regular file`);
      return false;
    }
    if (info.size === 0) {
      errors.push(`private key ${path} is empty`);
      return false;
    }
    if (info.mode !== null && (info.mode & 0o077) !== 0) {
      warnings.push(
        `private key ${path} is readable by group or others; restrict it to its owner (a container mount may ignore file modes)`,
      );
    }
    return true;
  } catch (err) {
    errors.push(`private key ${path} cannot be read: ${causeOf(err)}`);
    return false;
  }
}

async function checkInstallation(
  input: ManagedReadinessInput,
  report: ManagedReadinessReport,
): Promise<void> {
  const { errors, warnings } = report;
  let installation: Awaited<ReturnType<typeof readAppInstallation>>;
  const observed = observedFetch(input.fetchFn ?? globalThis.fetch);
  try {
    installation = await readAppInstallation(input.app, observed.fetchFn);
  } catch (err) {
    observed.listFor(report, err).push(
      `GitHub App installation check failed: ${causeOf(err)}`,
      "not checked: role permissions and repository access",
    );
    return;
  }
  const { installed } = installation;

  for (const role of ["coordinator", "coding", "read"] as const) {
    const missing = Object.entries(ROLE_NEEDS[role])
      .filter(([name, level]) => !holds(installed[name], level))
      .map(([name, level]) => `${name}: ${level}`);
    report.roles[role].missing = missing;
    if (missing.length > 0) {
      errors.push(`the ${role} role is missing ${missing.join(", ")}`);
    }
  }
  for (const [name, level, effect] of USEFUL) {
    if (!holds(installed[name], level)) {
      warnings.push(
        `the installation does not grant ${name}: ${level}; ${effect}`,
      );
    }
  }
  const excess = Object.entries(installed)
    .filter(([name, level]) =>
      (name === "administration" && holds(level, "write")) ||
      name.startsWith("organization_")
    )
    .map(([name, level]) => `${name}: ${level}`);
  if (excess.length > 0) {
    warnings.push(
      `the installation holds ${
        excess.join(", ")
      }; no token the worker mints requests it above its ceiling, but the App should drop it`,
    );
  }

  await checkRepositories(input, installation.jwt, report);
}

async function checkRepositories(
  input: ManagedReadinessInput,
  jwt: string,
  report: ManagedReadinessReport,
): Promise<void> {
  const { errors, warnings } = report;
  const wanted = [...new Set(input.repositories)];
  if (wanted.length === 0) {
    errors.push(
      "not checked: no monitored or coordination repositories are configured",
    );
    return;
  }
  const fetchFn = input.fetchFn ?? globalThis.fetch;
  const observed = observedFetch(fetchFn);
  // Listing keeps its own time limit when no fetch was injected.
  const listing = observedFetch(fetchWithTimeout);
  let listed = observed;
  let token: string | undefined;
  try {
    token = (await getInstallationToken(
      jwt,
      input.app.installationId,
      observed.fetchFn,
      undefined,
      { metadata: "read" },
    )).token;
    if (!input.fetchFn) listed = listing;
    const accessible = await listBabysitterRepositories(
      token,
      listed.fetchFn,
    );
    for (const repo of wanted) {
      const list = accessible.has(repo.toLowerCase())
        ? report.repositories.reachable
        : report.repositories.missing;
      list.push(repo);
    }
    const { reachable, missing } = report.repositories;
    if (reachable.length === 0) {
      errors.push(
        `the installation reaches none of the configured repositories: ${
          missing.join(", ")
        }`,
      );
    } else if (missing.length > 0) {
      warnings.push(`the installation does not reach ${missing.join(", ")}`);
    }
  } catch (err) {
    listed.listFor(report, err).push(
      `not checked: repository access: ${causeOf(err, [jwt, token ?? ""])}`,
    );
  } finally {
    if (token !== undefined) {
      try {
        await revokeInstallationToken(token, fetchFn);
      } catch (err) {
        warnings.push(
          `could not revoke the listing token: ${causeOf(err, [token])}`,
        );
      }
    }
  }
}

/** Other hosts recognise this one's PRs and claims only by its App login. */
async function checkLogin(
  input: ManagedReadinessInput,
  report: ManagedReadinessReport,
): Promise<void> {
  const observed = observedFetch(input.fetchFn ?? globalThis.fetch);
  try {
    const login = await getGitHubAppBotLogin(input.app, observed.fetchFn);
    const known = input.serviceAccounts.some((name) =>
      name.toLowerCase() === login.toLowerCase()
    );
    if (!known) {
      report.errors.push(
        `${login} is not in service_accounts, so other hosts would not recognise its PRs and claims`,
      );
    }
  } catch (err) {
    observed.listFor(report, err).push(
      `not checked: App login: ${causeOf(err)}`,
    );
  }
}

/** The ledger informs; the live checks decide readiness. */
async function readHealth(
  input: ManagedReadinessInput,
  report: ManagedReadinessReport,
): Promise<void> {
  if (!input.healthFile) return;
  const read = await readCredentialHealth(input.healthFile);
  if (read.kind === "unreadable") {
    report.warnings.push(`credential health record unreadable: ${read.cause}`);
  }
  if (read.kind !== "record") return;
  const failing = Object.entries(read.ledger.scopes)
    .filter(([, record]) => record.status === "failing");
  report.lastHealth = Object.fromEntries(failing);
  for (const [scope, record] of failing) {
    report.warnings.push(
      `the credential for ${scope} has been failing since ${
        record.firstFailureAt ?? "an unknown time"
      }: ${causeOf(record.cause ?? "no cause recorded")}`,
    );
  }
}

// --- The process's registered check ---

/** A readiness check bound to this host's configuration. */
export type ManagedReadinessCheck = () => Promise<ManagedReadinessReport>;

let registered: ManagedReadinessCheck | undefined;

/** Register, or clear with `undefined`, the check the auth check runs. */
export function setManagedReadinessCheck(
  check: ManagedReadinessCheck | undefined,
): void {
  registered = check;
}

export function managedReadinessCheck(): ManagedReadinessCheck | undefined {
  return registered;
}

/**
 * Register the check for a loaded config. Does nothing without managed mode or
 * a repository list.
 */
export function registerManagedReadiness(
  config:
    & Pick<WorkerConfig, "requiredGithubApp">
    & Partial<Pick<WorkerConfig, "repos" | "serviceAccounts" | "workDir">>,
  privateKeyPath?: string,
): void {
  const app = config.requiredGithubApp;
  const { repos, serviceAccounts, workDir } = config;
  if (!app || !repos) return;
  setManagedReadinessCheck(() =>
    checkManagedCredentialReadiness({
      app: { ...app, privateKeyPath: privateKeyPath ?? app.privateKeyPath },
      repositories: [...repos, ...(app.coordinationRepositories ?? [])],
      serviceAccounts: serviceAccounts ?? [],
      ...(workDir ? { healthFile: managedCredentialHealthFile(workDir) } : {}),
    })
  );
}
