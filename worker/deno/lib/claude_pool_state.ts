/**
 * The host's non-secret view of the Claude token pool, handed to a container
 * that holds only one of its tokens (Issue #5973).
 *
 * The host launch plan stages exactly one pool token into the container, so
 * in-container code that used to read the whole pool — the weekly pace gate
 * (Issue #2647) and the health gate's rotation (Issue #2637) — would see a
 * pool of one. The host therefore writes this file beside the staged token:
 * every pool member's **label** and the budget figures it measured at launch,
 * never a token value. The container judges the pool from it, and when its
 * own token is spent while another label still has budget, it ends the launch
 * so the host launcher selects that token at the next launch, rather than
 * switching to a fallback provider.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import type {
  ClaudeBudgetWindowName,
  ClaudeTokenBudget,
  ClaudeTokenBudgetWindow,
} from "./claude_token_budget.ts";
import { readTextFileNoFollow } from "./file_utils.ts";

/**
 * The largest provider credential-directory file, pool state or host spent
 * record the host reads (Issue #5973). Token files, `pool-state.json` and the
 * spent record are a few hundred bytes; the cap stops a large backup or notes
 * file in the provider directory, or a planted record, from being read whole.
 */
export const MAX_CREDENTIAL_INPUT_BYTES = 64 * 1024;

/**
 * Read a credential input as text within {@link MAX_CREDENTIAL_INPUT_BYTES},
 * refusing a link and a file over the cap (Issue #5973). An absent file is
 * null. The refusal names the path and the cap, never the contents.
 */
export async function readCredentialInput(
  path: string,
  maxBytes = MAX_CREDENTIAL_INPUT_BYTES,
): Promise<string | null> {
  const read = await readTextFileNoFollow(path, { maxBytes });
  if (!read.ok) throw read.error;
  return read.value;
}

/** The most labels a relaunch carries between containers (Issue #5973). */
export const MAX_RELAUNCH_LABELS = 16;

/**
 * Parse a comma-separated list of pool labels a review round's relaunch
 * carries between containers (Issue #5973). Every entry must be a pool label;
 * duplicates collapse and the list is capped, so the state stays bounded.
 *
 * @throws When an entry is not a pool label or the list is over the cap.
 */
export function parseClaudeLabelList(value: string): string[] {
  const labels = [
    ...new Set(
      value.split(",").map((label) => label.trim()).filter((l) => l !== ""),
    ),
  ];
  for (const label of labels) {
    if (!POOL_LABEL_PATTERN.test(label)) {
      throw new Error(
        `Refusing Claude label ${JSON.stringify(label)}: not a credential ` +
          `file stem (Issue #5973).`,
      );
    }
  }
  if (labels.length > MAX_RELAUNCH_LABELS) {
    throw new Error(
      `Refusing ${labels.length} Claude labels: at most ` +
        `${MAX_RELAUNCH_LABELS} are carried between containers (Issue #5973).`,
    );
  }
  return labels;
}

/** The file name the host writes in the staged `claude` sub-directory. */
export const CLAUDE_POOL_STATE_FILE = "pool-state.json";

/** One pool member as the host saw it at launch. */
export interface ClaudePoolStateToken {
  /** The token's file stem (`provider`, `provider-2`), never its value. */
  readonly label: string;
  /** The figures measured at launch, or null when none were. */
  readonly budget: ClaudeTokenBudget | null;
}

/** The host pool, as written into the container's staged credentials. */
export interface ClaudePoolState {
  readonly version: 1;
  /** The label of the token staged into this container. */
  readonly held: string;
  /** Every pool member, the held one included. */
  readonly tokens: readonly ClaudePoolStateToken[];
}

/** A pool label is a credential file stem: `provider`, `provider-2`, … */
export const POOL_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const WINDOW_NAMES: readonly ClaudeBudgetWindowName[] = [
  "five_hour",
  "seven_day",
];
const UNKNOWN_REASON_PATTERN =
  /^(missing-token|timeout|network-error|unrecognised-response-shape|http-\d+)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && POOL_LABEL_PATTERN.test(value) &&
    value !== "." && value !== "..";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isFraction(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isWindowName(value: unknown): value is ClaudeBudgetWindowName {
  return WINDOW_NAMES.includes(value as ClaudeBudgetWindowName);
}

function parseWindow(value: unknown): ClaudeTokenBudgetWindow | null {
  if (!isRecord(value)) return null;
  if (!isWindowName(value.window)) return null;
  if (!isFraction(value.remainingFraction)) return null;
  if (!isFiniteNumber(value.resetAt)) return null;
  return {
    window: value.window,
    remainingFraction: value.remainingFraction,
    resetAt: value.resetAt,
  };
}

/**
 * Rebuild a budget from its JSON form, keeping only the fields the pool uses.
 * Free text (`detail`) is dropped: a label and figures are all that may cross.
 */
function parseBudget(value: unknown, label: string): ClaudeTokenBudget | null {
  if (!isRecord(value) || value.label !== label) return null;
  if (value.known === false) {
    if (
      typeof value.reason !== "string" ||
      !UNKNOWN_REASON_PATTERN.test(value.reason)
    ) return null;
    return {
      known: false,
      label,
      reason: value.reason as Extract<
        ClaudeTokenBudget,
        { known: false }
      >["reason"],
    };
  }
  if (value.known !== true) return null;
  if (!isFraction(value.remainingFraction)) return null;
  if (!isFiniteNumber(value.resetAt)) return null;
  if (!isWindowName(value.window)) return null;
  if (!Array.isArray(value.windows)) return null;
  const windows: ClaudeTokenBudgetWindow[] = [];
  for (const raw of value.windows) {
    const window = parseWindow(raw);
    if (window === null) return null;
    windows.push(window);
  }
  return {
    known: true,
    label,
    remainingFraction: value.remainingFraction,
    resetAt: value.resetAt,
    window: value.window,
    windows,
  };
}

/**
 * Parse the host's pool state, strictly. A missing or wrongly typed required
 * field, an unsafe label, a duplicate or a malformed budget answers null, so a
 * damaged file is treated exactly like an absent one. Unknown keys are
 * ignored.
 *
 * @param text - The file's contents.
 * @returns The state, or null when it is not a valid one.
 */
function parseClaudePoolState(text: string): ClaudePoolState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.version !== 1) return null;
  if (!isLabel(raw.held)) return null;
  if (!Array.isArray(raw.tokens) || raw.tokens.length === 0) return null;
  const tokens: ClaudePoolStateToken[] = [];
  const seen = new Set<string>();
  for (const entry of raw.tokens) {
    if (!isRecord(entry) || !isLabel(entry.label)) return null;
    if (seen.has(entry.label)) return null;
    seen.add(entry.label);
    let budget: ClaudeTokenBudget | null = null;
    if (entry.budget !== null) {
      budget = parseBudget(entry.budget, entry.label);
      if (budget === null) return null;
    }
    tokens.push({ label: entry.label, budget });
  }
  if (!seen.has(raw.held)) return null;
  return {
    version: 1,
    held: raw.held,
    tokens,
  };
}

/**
 * Read the pool state from a staged `claude` sub-directory.
 *
 * @param subdirPath - The provider's credential sub-directory.
 * @returns The state, or null when the file is absent or invalid.
 */
export async function readClaudePoolState(
  subdirPath: string,
  log: (message: string) => void = () => {},
): Promise<ClaudePoolState | null> {
  const path = `${subdirPath}/${CLAUDE_POOL_STATE_FILE}`;
  let text: string | null;
  try {
    text = await readCredentialInput(path);
  } catch (error) {
    log(
      `claude-pool-state: ${path} unreadable or over the ` +
        `${MAX_CREDENTIAL_INPUT_BYTES}-byte cap, judging this container's ` +
        `token alone: ${
          error instanceof Error ? error.message : String(error)
        } (Issue #5973)`,
    );
    return null;
  }
  // Absent is the normal case: a single-token host, or a plan with no pool.
  if (text === null) return null;
  const state = parseClaudePoolState(text);
  if (state === null) {
    log(
      `claude-pool-state: ${path} is not a valid pool state, judging this ` +
        `container's token alone (Issue #5973)`,
    );
  }
  return state;
}

/**
 * Whether a measured budget still has headroom on every window it reports
 * (Issue #2637).
 *
 * Exhausted means a window at zero whose reset is still ahead — the five-hour
 * window and the weekly limit alike. A window whose reset has passed has
 * reopened, whatever the snapshot last said. An unknown budget is not
 * evidence of headroom.
 */
export function hasBudgetLeft(budget: ClaudeTokenBudget, now: number): boolean {
  if (!budget.known) return false;
  const windows = budget.windows.length > 0 ? budget.windows : [{
    window: budget.window,
    remainingFraction: budget.remainingFraction,
    resetAt: budget.resetAt,
  }];
  return windows.every((window) =>
    window.remainingFraction > 0 || window.resetAt <= now
  );
}

/**
 * Another host pool label worth relaunching for: not held by this container,
 * not excluded, and measured at launch with headroom on every window.
 *
 * @param state - The host's pool state.
 * @param options.exclude - Labels never to name (already tried or held).
 * @param options.now - Current time in epoch milliseconds.
 * @returns The first such label in the host's order, or null.
 */
export function relaunchLabelWithBudget(
  state: ClaudePoolState,
  options: { exclude?: readonly string[]; now: number },
): string | null {
  for (const token of state.tokens) {
    if (token.label === state.held) continue;
    if (options.exclude?.includes(token.label)) continue;
    if (token.budget === null) continue;
    if (hasBudgetLeft(token.budget, options.now)) return token.label;
  }
  return null;
}
