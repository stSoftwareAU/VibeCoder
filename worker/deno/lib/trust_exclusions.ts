/**
 * Trust exclusion sources (Issue #251, parent #234).
 *
 * The derived allowlist excludes the worker's own accounts and, optionally,
 * the members of a named GitHub org team. A failed exclusion fetch is a
 * hard error — never an empty set — so a missing `read:org` scope cannot
 * silently widen trust.
 *
 * Australian English throughout (behaviour, organised, normalised).
 */

import { spawnGh } from "./gh_spawn.ts";
import { normaliseLogin } from "./identity_guard.ts";
import { parseJsonArrayPages } from "./json_array_pages.ts";

/** The only shape GitHub itself guarantees is a bot: the `[bot]` suffix. */
const BOT_SUFFIX = /\[bot\]$/;

/**
 * Known bot-account patterns. Single source of truth for `[bot]` detection
 * (Issue #251). Previously forked across `security.ts` (`BOT_PATTERNS`) and
 * `config_validator.ts` (`KNOWN_NON_SUFFIX_BOTS`).
 *
 * All but the first are **prefix** matches, so `cursorjoe` and `snyked` read
 * as bots here. That is deliberate for the trust paths this list serves —
 * over-detecting a bot only withholds trust — but it must never decide
 * whether the worker takes over a PR. Use
 * {@link isBotAuthorForMaintenance} for that (Issue #1872).
 */
const BOT_PATTERNS: readonly RegExp[] = [
  BOT_SUFFIX,
  /^github-copilot/,
  /^copilot/,
  /^cursor/,
  /^dependabot/,
  /^renovate/,
  /^snyk/,
  /^codecov/,
];

/**
 * Known bot-shaped names that do not carry the `[bot]` suffix.
 * Accepted by `trusted_review_bots` without warning (Issue #1856) and
 * treated as bots by {@link isBotLogin}.
 */
const KNOWN_NON_SUFFIX_BOTS: ReadonlySet<string> = new Set([
  "dependabot",
  "renovate",
  "github-actions",
]);

/** `org/slug` — both halves are required for `orgs/<org>/teams/<slug>/members`. */
const ORG_TEAM_SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** GitHub login shape used by `config.ts` for allowed authors. */
const USERNAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*(\[bot\])?$/;

/** Why a configured team fetch failed. Never paired with a members set. */
export type TeamFetchReason =
  | "http-403"
  | "http-404"
  | "malformed-json"
  | "invalid-slug"
  | "invalid-login"
  | "gh-exit";

/** Structured failure — deliberately has no `members` field. */
export interface TeamFetchError {
  reason: TeamFetchReason;
  message: string;
  status?: number;
}

/**
 * Outcome of {@link fetchTeamMembers}.
 *
 * `members` exists only on a successful fetch. An error result and the
 * "exclusion off" result both omit it so a caller cannot accidentally
 * spread `[]` into exclusions.
 */
export type TeamMemberSet =
  | { ok: true; value: { kind: "off" } }
  | { ok: true; value: { kind: "members"; members: ReadonlySet<string> } }
  | { ok: false; error: TeamFetchError };

/** Reserved for API symmetry with the collaborator-fetch sibling. */
export type FetchTeamMembersDeps = Record<PropertyKey, never>;

/**
 * The single `[bot]`-detection predicate in the worker.
 *
 * True when `login` matches a {@link BOT_PATTERNS} pattern or is a
 * known bot that does not carry the `[bot]` suffix. Comparison is
 * case-insensitive ({@link normaliseLogin}).
 */
export function isBotLogin(login: string): boolean {
  const normalised = normaliseLogin(login);
  if (!normalised) return false;
  if (KNOWN_NON_SUFFIX_BOTS.has(normalised)) return true;
  return BOT_PATTERNS.some((pattern) => pattern.test(normalised));
}

/**
 * The admission-grade bot predicate: may the worker take this PR over?
 *
 * Admission is not a trust question, it is an ownership one. A scan that
 * admits a PR claims it, pushes fix commits to its head branch, answers its
 * comments and arms auto-merge — so a false positive adopts a human's PR
 * uninvited, the exact outcome `docs/HUMAN-PR-POLICY.md` exists to prevent.
 * {@link isBotLogin}'s prefix patterns cannot carry that weight: they read
 * `cursorjoe` and `snyked` as bots (Issue #1872).
 *
 * This predicate therefore matches only what GitHub itself attests — the
 * `[bot]` suffix — or an exact member of {@link KNOWN_NON_SUFFIX_BOTS}. No
 * prefix ever matches, so a human login is admitted only if it *is* one of
 * those three names. Comparison is case-insensitive
 * ({@link normaliseLogin}).
 *
 * It does not accept the `app/<slug>` spelling `gh pr list --json author`
 * reports for a GitHub App; pass such a login through
 * {@link normaliseGhAppLogin} first (Issue #4719).
 */
export function isBotAuthorForMaintenance(login: string): boolean {
  const normalised = normaliseLogin(login);
  if (!normalised) return false;
  if (KNOWN_NON_SUFFIX_BOTS.has(normalised)) return true;
  return BOT_SUFFIX.test(normalised);
}

/** `app/<slug>` as `gh pr list --json author` reports a GitHub App author. */
const GH_APP_LOGIN = /^app\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)$/i;

/**
 * Re-spell a `gh`-reported GitHub App author in the REST `<slug>[bot]` form
 * (Issue #4719).
 *
 * `gh pr list --json author` reports a GitHub App as
 * `{"is_bot":true,"login":"app/dependabot"}`, while the REST API and
 * {@link isBotAuthorForMaintenance} use `dependabot[bot]`. A `/` cannot occur
 * in a real user login, so `app/<slug>` is unambiguous. Anything else is
 * returned trimmed and otherwise unchanged.
 *
 * This is representation handling only. It confers no trust: admission still
 * goes through {@link isBotAuthorForMaintenance} plus the cross-repository and
 * fleet checks in `listBotPrs`.
 */
export function normaliseGhAppLogin(login: string): string {
  const trimmed = login.trim();
  const match = GH_APP_LOGIN.exec(trimmed);
  return match ? `${match[1]}[bot]` : trimmed;
}

/**
 * The login of an author, editor or actor read from a raw GraphQL query, in the
 * REST `<slug>[bot]` form for an App (Issue #5861).
 *
 * GraphQL gives an App its bare slug, which a user may also be called, so only
 * `__typename` tells them apart: every such query must select it.
 *
 * @returns The login, or `""` when GitHub names nobody.
 */
export function graphqlActorLogin(actor: unknown): string {
  const { __typename, login } = (actor ?? {}) as Record<string, unknown>;
  if (typeof login !== "string" || login === "") return "";
  return __typename === "Bot" && !BOT_SUFFIX.test(login)
    ? `${login}[bot]`
    : login;
}

/**
 * The configuration keys that name the fleet's own GitHub logins.
 *
 * Deliberately not named `VIBE_*`: `vibe_env_registry_test.ts` treats every
 * `VIBE_`-prefixed identifier in the source as an environment variable that
 * must be declared with a role, and this is a config-key list, not an env var.
 */
export const FLEET_LOGIN_CONFIG_KEYS = [
  "service_accounts",
  "fleet_pr_authors",
] as const;

/** Inputs from which the fleet's own logins are resolved. */
export interface VibeCoderLoginInput {
  /** `service_accounts` — the logins this fleet authenticates as. */
  serviceAccounts: readonly string[];
  /** `fleet_pr_authors` — sibling fleet hosts' logins. */
  fleetPrAuthors: readonly string[];
  /** This host's own resolved `gh` login, when known. */
  githubUser?: string;
}

/**
 * The single "these logins are Vibe Coders" set (Issue #1066).
 *
 * The fleet accounts hold write access by necessity — they push branches —
 * so under the collaborator-derived trust rule they would otherwise become
 * authors entitled to direct their own work, which is the exact opposite of
 * the requirement. The exclusion therefore defaults to the fleet login list
 * the configuration already carries (`service_accounts` and
 * `fleet_pr_authors`) plus this host's own login, with no operator action
 * required; `exclusion_team` remains an optional *additional* exclusion for
 * org-team-based setups.
 *
 * Bot-shaped logins among these inputs are included like any other account;
 * callers also apply {@link isBotLogin} to collaborator logins so a `[bot]`
 * account that is named nowhere here is still excluded.
 */
export function resolveVibeCoderLogins(
  input: VibeCoderLoginInput,
): Set<string> {
  const logins = new Set<string>();
  const add = (login: string | undefined) => {
    const normalised = normaliseLogin(login ?? "");
    if (normalised) logins.add(normalised);
  };
  add(input.githubUser);
  for (const account of input.serviceAccounts) add(account);
  for (const sibling of input.fleetPrAuthors) add(sibling);
  return logins;
}

/** Extract `(HTTP nnn)` or fall back to 403/404 keywords. */
function parseHttpStatus(message: string): number | null {
  if (!message) return null;
  const match = /\(HTTP (\d{3})\)/.exec(message);
  if (match) return Number(match[1]);
  const lower = message.toLowerCase();
  if (lower.includes("403") || lower.includes("forbidden")) return 403;
  if (lower.includes("404") || lower.includes("not found")) return 404;
  return null;
}

function errorResult(
  reason: TeamFetchReason,
  message: string,
  status?: number,
): TeamMemberSet {
  return {
    ok: false,
    error: { reason, message, ...(status ? { status } : {}) },
  };
}

/**
 * Parse a `gh api --paginate` team-members payload into normalised logins.
 *
 * Delegates page-boundary scanning to the shared
 * {@link parseJsonArrayPages}, which tracks JSON string state so a page
 * containing `][` inside a string value is not mistaken for a page
 * boundary. Throws {@link TeamMembersParseError} on malformed JSON or a
 * payload that is not an array of objects.
 */
function parseTeamMembers(raw: string): Set<string> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return new Set();

  let chunks: unknown[];
  try {
    chunks = parseJsonArrayPages(trimmed);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new TeamMembersParseError(`malformed-json:${message}`);
  }

  const members = new Set<string>();
  for (const entry of chunks) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new TeamMembersParseError(
        "malformed-json:team member entry is not an object",
      );
    }
    const login = (entry as { login?: unknown }).login;
    if (typeof login !== "string" || normaliseLogin(login).length === 0) {
      throw new TeamMembersParseError(
        "invalid-login:team member missing login",
      );
    }
    const normalised = normaliseLogin(login);
    if (!USERNAME_PATTERN.test(normalised) && !USERNAME_PATTERN.test(login)) {
      throw new TeamMembersParseError(
        `invalid-login:invalid team member login "${login}"`,
      );
    }
    members.add(normalised);
  }
  return members;
}

class TeamMembersParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamMembersParseError";
  }
}

/**
 * Fetch members of the configured exclusion team.
 *
 * No slug (empty / unset) means team exclusion is off — no `gh` call.
 * A configured slug that cannot be fetched is an error result with no
 * `members` field.
 *
 * @param orgTeamSlug - `org/slug` (e.g. `stSoftwareAU/vibe-workers`).
 * @param _deps - Reserved; tests inject `_setGhSpawnRunner`.
 */
export async function fetchTeamMembers(
  orgTeamSlug: string | undefined | null,
  _deps: FetchTeamMembersDeps = {},
): Promise<TeamMemberSet> {
  const trimmed = (orgTeamSlug ?? "").trim();
  if (!trimmed) {
    return { ok: true, value: { kind: "off" } };
  }
  if (!ORG_TEAM_SLUG.test(trimmed)) {
    return errorResult(
      "invalid-slug",
      `Exclusion team slug must be org/slug (e.g. stSoftwareAU/vibe-workers), got "${trimmed}"`,
    );
  }

  const spawned = await spawnGh(teamMembersArgs(trimmed));
  if (!spawned.success) {
    const detail = spawned.stderr.trim() || spawned.stdout.trim();
    const status = parseHttpStatus(`${spawned.stderr}\n${spawned.stdout}`);
    if (status === 403) {
      return errorResult(
        "http-403",
        `Team fetch 403 for ${trimmed} — token is missing read:org. ${detail}`,
        403,
      );
    }
    if (status === 404) {
      return errorResult(
        "http-404",
        `Team fetch 404 for ${trimmed} — team does not exist. ${detail}`,
        404,
      );
    }
    return errorResult(
      "gh-exit",
      `Team fetch failed for ${trimmed} (exit ${spawned.code}): ${detail}`,
    );
  }

  return parseTeamMembersPayload(spawned.stdout);
}

/**
 * The `gh api --paginate` arguments that list an `org/slug` team's members.
 * The caller checks the slug with {@link isOrgTeamSlug} first.
 */
export function teamMembersArgs(orgTeamSlug: string): string[] {
  const [org, slug] = orgTeamSlug.trim().split("/");
  return [
    "api",
    "--paginate",
    `orgs/${org}/teams/${slug}/members?per_page=100`,
  ];
}

/** Whether `value` has the `org/slug` shape a team fetch needs. */
export function isOrgTeamSlug(value: string): boolean {
  return ORG_TEAM_SLUG.test(value.trim());
}

/**
 * Read a team-members payload into the members set, with the same error
 * outcomes as {@link fetchTeamMembers}. Shared with callers that run `gh`
 * through their own runner (Issue #6516).
 */
export function parseTeamMembersPayload(raw: string): TeamMemberSet {
  try {
    const members = parseTeamMembers(raw);
    return { ok: true, value: { kind: "members", members } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("invalid-login:")) {
      return errorResult(
        "invalid-login",
        message.slice("invalid-login:".length),
      );
    }
    if (message.startsWith("malformed-json:")) {
      return errorResult(
        "malformed-json",
        message.slice("malformed-json:".length),
      );
    }
    return errorResult("malformed-json", message);
  }
}
