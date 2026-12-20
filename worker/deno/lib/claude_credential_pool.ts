/**
 * The process-wide Claude credential pool (Issue #1668, parent #1653).
 *
 * Worker start already ranks the host's Claude subscriptions and exports the
 * winner (#919, reshaped by #1623 and Issue #4504), but
 * that decision was taken once and never
 * revisited: a subscription that ran out part-way through a run took the retry
 * ladder and failed the run while another token in the pool sat untouched, and
 * nothing on the record said which candidates existed or why one was chosen.
 *
 * This module is the missing middle. It holds one **budget snapshot per
 * token**, refreshes only what has gone stale, applies the five-hour gate,
 * weekly-exhaustion check and most-seven-day-remaining ranking of
 * `claude_token_selection.ts` on demand, and replaces the run's single
 * exported token when asked:
 *
 * - {@link ClaudeCredentialPool.recordBudget} takes figures the run already
 *   has — the latest `rate_limit_event`, or a probe made elsewhere — so a
 *   selection made moments later costs no request at all.
 * - {@link ClaudeCredentialPool.recordExhaustion} marks a token's window spent
 *   from a usage-limit result. The API has just said the window is gone;
 *   probing to be told so again is a request spent to learn nothing.
 * - {@link ClaudeCredentialPool.selectEligible} refreshes any snapshot older
 *   than {@link CLAUDE_BUDGET_SNAPSHOT_MAX_AGE_MS}, ranks the pool, and
 *   returns the winner **only when it passes the five-hour gate**. Nothing
 *   worth switching to means `null`, never a token that would stall on its
 *   first call.
 * - {@link ClaudeCredentialPool.selectToken} is the same ranking wired as the
 *   start-up {@link ProviderTokenSelector} — with the gate applied as a
 *   *reason*, never as a filter. A start never refuses: refusing to spawn is
 *   a question for whatever gates a spawn, and a worker that would not start
 *   because every token is low is strictly worse than one that starts on the
 *   token which refills first.
 * - {@link ClaudeCredentialPool.applySelection} sets exactly the selected
 *   file's subscription OAuth variable, **replacing** the previous value.
 *   `applyProviderCredentialEnv` deliberately never clobbers — right for
 *   start-up, wrong for a switch — hence a separate function here. Nothing
 *   else is exported, so the Issue #919 guarantee that the environment carries
 *   exactly one subscription's credential still holds.
 *
 * Start-up and mid-run therefore share **one** snapshot store and **one**
 * rule, and every selection logs every candidate through
 * {@link formatClaudeTokenSelectionLog}, so both surfaces read alike.
 *
 * ## What it costs
 *
 * Start-up selection, {@link ClaudeCredentialPool.selectEligible} and
 * {@link ClaudeCredentialPool.readPoolBudgets} skip probing and ranking logs
 * with fewer than two pool candidates. Unlike those paths,
 * {@link ClaudeCredentialPool.selectAvailable} ranks even a single remaining
 * candidate, probing stale budgets and logging the ranking. A selection probes
 * only candidates whose snapshot has gone stale, and concurrent selections
 * share one in-flight probe per token rather than issuing one each.
 *
 * The environment is shared by every slot on the host, so a switch affects
 * spawns that start **after** it; agents already running keep the environment
 * they were given.
 *
 * Tokens are identified by **label** (`provider`, `provider-2`) throughout.
 * No token value is an input to anything this module logs, so none can reach a
 * log line, a comment or an error message.
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */

import {
  activeAgentProvider,
  type AgentProviderDescriptor,
  CLAUDE_PROVIDER_ID,
} from "./agent_provider.ts";
import {
  clearRateLimitSignal,
  isRateLimitActive,
  type RateLimitSignalData,
  readRateLimitSignal,
} from "./rate_limit_signal.ts";
import {
  type ClaudeBudgetFetch,
  type ClaudeBudgetWindowName,
  type ClaudeTokenBudget,
  type ClaudeTokenBudgetWindow,
  probeClaudeTokenBudget,
} from "./claude_token_budget.ts";
import {
  type ClaudePoolState,
  hasBudgetLeft,
  readClaudePoolState,
  relaunchLabelWithBudget,
} from "./claude_pool_state.ts";
import {
  formatClaudeTokenSelectionLog,
  rankClaudeTokenBudgets,
} from "./claude_token_selection.ts";
import {
  discoverProviderTokenFiles,
  type EnvLookup,
  providerPoolCandidates,
  type ProviderTokenFile,
  type ProviderTokenSelector,
  recordHeldProviderCredential,
  resolveCredentialDir,
  selectFirstProviderToken,
} from "./credential_preflight.ts";

/**
 * How old a budget snapshot may be before a selection re-measures it.
 *
 * Ten minutes: long enough that the probes of one start-up serve the
 * selections of the next few minutes for free, short enough that a token
 * burned down by a parallel slot is not chosen on figures describing a
 * subscription that no longer has them. Stated in `docs/SETUP.md` so an
 * operator reading the log knows when a fresh request is expected.
 */
export const CLAUDE_BUDGET_SNAPSHOT_MAX_AGE_MS = 10 * 60_000;

/** Prefix shared by every line this module logs itself. */
const LOG_PREFIX = "[SECURITY] claude token pool";

/** One window a usage-limit result reported as spent. */
export interface ClaudeExhaustedWindow {
  /** Which window ran out. */
  readonly window: ClaudeBudgetWindowName;
  /** When it rolls over, in epoch milliseconds. */
  readonly resetAt: number;
}

/** One token's last known budget, and when it was observed. */
export interface ClaudeBudgetSnapshot {
  /** The figures themselves. */
  readonly budget: ClaudeTokenBudget;
  /** When they were observed, in epoch milliseconds. */
  readonly observedAtMs: number;
}

/** Injection points and bounds; production passes only a log sink. */
export interface ClaudeCredentialPoolOptions {
  /** Injected `fetch`; production passes nothing and gets the global. */
  fetchFn?: ClaudeBudgetFetch;
  /** Per-probe timeout, forwarded to {@link probeClaudeTokenBudget}. */
  timeoutMs?: number;
  /** Endpoint override, for tests that assert what was called. */
  url?: string;
  /** Current time source; defaults to the wall clock. */
  now?: () => number;
  /** Where the decision log goes; defaults to discarding it. */
  log?: (message: string) => void;
  /** Snapshot age past which a candidate is re-probed. */
  snapshotMaxAgeMs?: number;
  /** Credential directory; defaults to the resolved one. */
  dir?: string;
  /** Environment lookup used to resolve the credential directory. */
  env?: EnvLookup;
  /** Provider whose pool this is; defaults to the active provider. */
  provider?: AgentProviderDescriptor;
  /** Token discovery seam; defaults to reading the credential directory. */
  discover?: () => Promise<readonly ProviderTokenFile[]>;
  /** Selector used at start-up when there is nothing to choose between. */
  fallback?: ProviderTokenSelector;
  /**
   * Reads the host's non-secret pool state staged beside this container's
   * one token (Issue #5973); defaults to the `pool-state.json` file in the
   * provider's credential sub-directory. Null means no state: the pool is
   * exactly what discovery finds, as before.
   */
  readPoolState?: () => Promise<ClaudePoolState | null>;
  /**
   * Labels the start-up selection leaves out while an untried candidate
   * remains (Issue #5973): subscriptions an earlier container of the same
   * review round already tried for the model it is relaunched for. Ranking
   * alone would stage the same winner again, because a model-specific cap
   * need not move the five-hour or seven-day figures. Discovery and the pool
   * state stay whole; only the start-up choice changes.
   */
  avoidLabels?: readonly string[];
}

/** The pool's operations. One instance serves a whole worker process. */
export interface ClaudeCredentialPool {
  /**
   * Record figures the run already holds, so the next selection need not
   * measure this token again.
   *
   * @param label - The token's file stem, never its value.
   * @param budget - The figures, exactly as a probe would report them.
   * @param observedAtMs - When they were observed, in epoch milliseconds.
   */
  recordBudget(
    label: string,
    budget: ClaudeTokenBudget,
    observedAtMs: number,
  ): void;

  /**
   * Mark a token's windows spent from a usage-limit result, with no probe.
   *
   * @param label - The token's file stem, never its value.
   * @param windows - The windows the result reported as exhausted, with their
   *   resets. Must name at least one — an exhaustion recording nothing would
   *   quietly leave the spent token eligible.
   */
  recordExhaustion(
    label: string,
    windows: readonly ClaudeExhaustedWindow[],
  ): void;

  /**
   * The best token worth switching to right now, or null when none is.
   *
   * @param now - Current time in epoch milliseconds; defaults to the clock.
   * @returns The winning token file, or null when nothing passes the gate or
   *   the host has fewer than two pool candidates.
   */
  selectEligible(now?: number): Promise<ProviderTokenFile | null>;

  /**
   * The best-ranked token that still has budget on **every** window, or null
   * when every token is exhausted (Issue #2637).
   *
   * The question a fallback provider must be asked behind: the owner's rule
   * is to drain Claude completely before flipping, so one spent subscription
   * rotates to the next rather than to another vendor. Unlike
   * {@link selectEligible} there is no five-hour *ranking* gate and no
   * two-candidate minimum — a token with 5% of its window left is not
   * exhausted — but a token whose budget could not be measured is not chosen
   * either: headroom has to be evidenced, or a failed probe would ping-pong
   * the run between two spent tokens.
   *
   * @param options.exclude - A label never to choose (the token just refused).
   * @param options.excludeLabels - All subscription labels already tried.
   * @param options.now - Current time in epoch milliseconds.
   * @returns The token to switch to, or null when none has budget left.
   */
  selectAvailable(
    options?: {
      exclude?: string;
      excludeLabels?: readonly string[];
      now?: number;
    },
  ): Promise<ProviderTokenFile | null>;

  /**
   * Every pool candidate's budget, for judging the weekly pace across the
   * whole pool (Issue #2647), or null when the host holds fewer than two
   * candidates — a single-token host keeps judging its one token exactly as
   * before, and makes no request here.
   *
   * Refreshes only the snapshots older than
   * {@link CLAUDE_BUDGET_SNAPSHOT_MAX_AGE_MS}, sharing any probe already in
   * flight, and logs nothing: this is a reading, not a selection.
   *
   * @param now - Current time in epoch milliseconds; defaults to the clock.
   * @returns One budget per candidate, labelled by file stem, or null.
   */
  readPoolBudgets(now?: number): Promise<readonly ClaudeTokenBudget[] | null>;

  /**
   * How many subscription tokens this host's pool holds, discovered at most
   * once and shared with every selection (Issue #2024).
   */
  candidateCount(): Promise<number>;

  /**
   * Another host pool label worth relaunching for (Issue #5973): a label the
   * host launcher holds but this container does not, measured at launch with
   * budget left on every window. Null when there is no host pool state or no
   * such label. The container cannot switch to it — it holds one token — so
   * a caller ends the launch and the launcher selects afresh.
   *
   * @param options.excludeLabels - Labels never to name.
   */
  relaunchLabel(
    options?: { excludeLabels?: readonly string[] },
  ): Promise<string | null>;

  /** The start-up selector: the ranking winner, with no gate filter. */
  readonly selectToken: ProviderTokenSelector;

  /**
   * Replace the run environment's Claude subscription token with this file's.
   *
   * @param token - The token file to switch to.
   * @param setEnv - Establishes a variable in the run environment.
   * @returns The single variable name that was set.
   * @throws When the file carries no subscription OAuth token to switch to.
   */
  applySelection(
    token: ProviderTokenFile,
    setEnv: (name: string, value: string) => void,
  ): string;
}

/**
 * Build a budget snapshot for a token whose windows are known to be spent.
 *
 * The headline figure is the soonest of them: with every named window at zero
 * the constraint that bites first is the one that reopens first.
 */
function exhaustedBudget(
  label: string,
  windows: readonly ClaudeExhaustedWindow[],
): ClaudeTokenBudget {
  const spent: ClaudeTokenBudgetWindow[] = windows.map((window) => ({
    window: window.window,
    remainingFraction: 0,
    resetAt: window.resetAt,
  }));
  const headline = spent.reduce((soonest, candidate) =>
    candidate.resetAt < soonest.resetAt ? candidate : soonest
  );
  return {
    known: true,
    label,
    remainingFraction: 0,
    resetAt: headline.resetAt,
    window: headline.window,
    windows: spent,
  };
}

/**
 * Create a Claude credential pool.
 *
 * The instance is built **once per worker process** (`run_worker.ts` builds
 * it in `createDefaultRunWorkerDeps`), so start-up and every later selection
 * share one snapshot store.
 *
 * @param options - Injected bounds, clock, log sink, discovery and fallback.
 * @returns The pool.
 */
export function createClaudeCredentialPool(
  options: ClaudeCredentialPoolOptions = {},
): ClaudeCredentialPool {
  const clock = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const maxAgeMs = options.snapshotMaxAgeMs ??
    CLAUDE_BUDGET_SNAPSHOT_MAX_AGE_MS;
  const fallback = options.fallback ?? selectFirstProviderToken;

  /** Last known figures per token label. */
  const snapshots = new Map<string, ClaudeBudgetSnapshot>();
  /** One shared promise per token being refreshed, so probes never double. */
  const inFlight = new Map<string, Promise<ClaudeTokenBudget>>();
  /** Discovery, resolved at most once and shared by concurrent callers. */
  let discovered: Promise<ProviderTokenFile[]> | null = null;
  /** The provider descriptor, resolved on first use rather than at build. */
  let provider: AgentProviderDescriptor | null = null;
  /** The host's staged pool state, read at most once (Issue #5973). */
  let poolState: Promise<ClaudePoolState | null> | null = null;

  return {
    recordBudget(label, budget, observedAtMs) {
      const key = label.trim();
      if (key.length === 0) {
        throw new Error(
          `${LOG_PREFIX}: a budget snapshot needs the token's label`,
        );
      }
      if (!Number.isFinite(observedAtMs)) {
        throw new Error(
          `${LOG_PREFIX}: ${key} snapshot needs a finite observation time`,
        );
      }
      snapshots.set(key, { budget, observedAtMs });
    },

    recordExhaustion(label, windows) {
      const key = label.trim();
      if (key.length === 0) {
        throw new Error(
          `${LOG_PREFIX}: an exhaustion needs the token's label`,
        );
      }
      if (windows.length === 0) {
        // Recording nothing would leave the spent token eligible while
        // looking like the exhaustion had been handled.
        throw new Error(
          `${LOG_PREFIX}: ${key} exhaustion named no window`,
        );
      }
      snapshots.set(key, {
        budget: exhaustedBudget(key, windows),
        observedAtMs: clock(),
      });
      log(
        `${LOG_PREFIX}: ${key} recorded as spent on ` +
          `${windows.map((window) => window.window).join(", ")} ` +
          `without a probe`,
      );
    },

    async selectEligible(now = clock()) {
      const pool = await candidates();
      // Nothing to choose between: no probe, no log, no change from today.
      if (pool.length < 2) return null;
      const ranking = await rankPool(pool, now);
      // Ranking preserves every member of this non-empty pool.
      const winner = ranking.winner!;
      // The five-hour gate decides whether a window can run now. A spent
      // seven-day window is a separate exhaustion check.
      if (
        !winner.passesFiveHourGate || winner.sevenDaySpent
      ) return null;
      return pool[winner.index] ?? null;
    },

    async selectAvailable(selection = {}) {
      const now = selection.now ?? clock();
      const exclude = selection.exclude?.trim();
      const pool = (await candidates()).filter((token) =>
        token.label !== exclude &&
        !selection.excludeLabels?.includes(token.label)
      );
      if (pool.length === 0) return null;
      const ranking = await rankPool(pool, now);
      const winner = ranking.ranked.find((candidate) =>
        hasBudgetLeft(candidate.budget, now)
      );
      return winner === undefined ? null : pool[winner.index] ?? null;
    },

    async readPoolBudgets(now = clock()) {
      const pool = await candidates();
      // Issue #5973: the host's labels this container does not hold, judged
      // on the figures the host measured at launch.
      const hostOnly = await hostOnlyTokens(pool);
      // A single token is judged on its own, as it always was.
      if (pool.length + hostOnly.length < 2) return null;
      const local = await Promise.all(
        pool.map((token) => budgetFor(token, now)),
      );
      return [
        ...local,
        ...hostOnly.map((token) =>
          token.budget ?? {
            known: false as const,
            label: token.label,
            reason: "missing-token" as const,
          }
        ),
      ];
    },

    async candidateCount() {
      const pool = await candidates();
      return pool.length + (await hostOnlyTokens(pool)).length;
    },

    async relaunchLabel(selection = {}) {
      const state = await hostPoolState();
      if (state === null) return null;
      const local = (await candidates()).map((token) => token.label);
      return relaunchLabelWithBudget(state, {
        exclude: [...local, ...(selection.excludeLabels ?? [])],
        now: clock(),
      });
    },

    selectToken: async (tokens, provider) => {
      // Every enabled provider is offered this selector, and this pool holds
      // one vendor's snapshots, keyed by a file stem every vendor reproduces.
      // Another vendor's tokens are not ours to rank — or to send to
      // Anthropic's budget endpoint.
      if (provider.id !== poolProvider().id) {
        return await fallback(tokens, provider);
      }
      const pool = providerPoolCandidates(tokens);
      if (pool.length < 2) return await fallback(tokens, provider);
      // Discovery has already happened upstream; reuse it rather than reading
      // the credential directory a second time.
      discovered ??= Promise.resolve(pool);
      const now = clock();
      // Issue #2002: a token this process already knows to be spent — a
      // usage-limit signal left by the previous run named it — is left out
      // of the start-up ranking while another candidate exists. Ranking
      // would otherwise place it FIRST when every probe fails, because a
      // recorded exhaustion is a measured budget and "measured beats
      // unmeasured"; that is how a start re-exported a weekly-spent
      // subscription and re-armed an 80-hour pause.
      const startable = withoutRecordedSpent(pool, now);
      // Issue #5973: an untried subscription first; when every candidate was
      // tried, the ranking chooses among them all, as before.
      const avoid = options.avoidLabels ?? [];
      const untried = startable.filter((token) => !avoid.includes(token.label));
      const offered = untried.length > 0 ? untried : startable;
      const ranking = await rankPool(offered, now);
      // A start never refuses: the gate is logged as the reason, not applied
      // as a filter. Ranking drops nothing, so a pool of two always has a
      // winner.
      return ranking.winner === null
        ? null
        : offered[ranking.winner.index] ?? null;
    },

    applySelection(token, setEnv) {
      const name = token.poolMember ? token.name : null;
      const value = token.value;
      if (name === null || value === null || value.trim().length === 0) {
        throw new Error(
          `${LOG_PREFIX}: ${token.label} carries no subscription OAuth token ` +
            `to switch the run environment to`,
        );
      }
      // A switch replaces ONE variable. Start-up exports every recognised
      // entry of the file it chose, so a pool file carrying a second
      // credential beside its OAuth token would leave the previous file's
      // second credential standing next to the new token — two subscriptions
      // in one environment, which is the one thing #919 rules out. Refuse
      // loudly rather than half-switch.
      if (token.entries.length > 1) {
        throw new Error(
          `${LOG_PREFIX}: ${token.label} carries ${token.entries.length} ` +
            `credential variables, so switching to it cannot leave exactly ` +
            `one in the environment — keep one credential per pool file`,
        );
      }
      // Replacing, not adding: exactly one Claude token variable is left in
      // the environment, carrying the newly selected file's value.
      setEnv(name, value);
      recordHeldProviderCredential(poolProvider().id, token.label);
      log(
        `${LOG_PREFIX}: run environment switched to ${token.label} (${name})`,
      );
      return name;
    },
  };
  /**
   * The pool minus every token recorded as spent with a reset still ahead.
   * Answers the whole pool when nothing is recorded spent, or when everything
   * is — a start never refuses, so with nothing better on offer the ranking
   * falls back to the soonest reset as it always has.
   */
  function withoutRecordedSpent(
    pool: readonly ProviderTokenFile[],
    now: number,
  ): ProviderTokenFile[] {
    const spent = pool.filter((token) => {
      const snapshot = snapshots.get(token.label);
      return snapshot !== undefined && snapshot.budget.known &&
        snapshot.budget.remainingFraction <= 0 &&
        snapshot.budget.resetAt > now;
    });
    if (spent.length === 0 || spent.length === pool.length) return [...pool];
    for (const token of spent) {
      const snapshot = snapshots.get(token.label);
      const resetAt = snapshot?.budget.known
        ? new Date(snapshot.budget.resetAt).toISOString()
        : "unknown";
      log(
        `${LOG_PREFIX}: ${token.label} is recorded as spent until ${resetAt} ` +
          `— left out of the start-up ranking`,
      );
    }
    return pool.filter((token) => !spent.includes(token));
  }

  /** The host's pool state, read at most once (Issue #5973). */
  function hostPoolState(): Promise<ClaudePoolState | null> {
    poolState ??= (options.readPoolState ?? (() =>
      readClaudePoolState(
        `${
          options.dir ?? resolveCredentialDir(options.env)
        }/${poolProvider().credentials.subdir}`,
        log,
      )))().catch((error) => {
        log(
          `${LOG_PREFIX}: host pool state unreadable, judging this ` +
            `container's token alone: ${
              error instanceof Error ? error.message : String(error)
            } (Issue #5973)`,
        );
        return null;
      });
    return poolState;
  }

  /** Host pool members this container's discovery did not find. */
  async function hostOnlyTokens(
    pool: readonly ProviderTokenFile[],
  ): Promise<ClaudePoolState["tokens"]> {
    const state = await hostPoolState();
    if (state === null) return [];
    const local = new Set(pool.map((token) => token.label));
    return state.tokens.filter((token) => !local.has(token.label));
  }

  /** The pool candidates for this host, discovered at most once. */
  function candidates(): Promise<ProviderTokenFile[]> {
    discovered ??= discoverPool();
    return discovered;
  }

  /** The provider this pool belongs to, resolved once. */
  function poolProvider(): AgentProviderDescriptor {
    provider ??= options.provider ?? activeAgentProvider();
    return provider;
  }

  /** Read the credential directory and keep the subscription tokens. */
  async function discoverPool(): Promise<ProviderTokenFile[]> {
    const tokens = options.discover
      ? await options.discover()
      : await discoverProviderTokenFiles(
        options.dir ?? resolveCredentialDir(options.env),
        poolProvider(),
      );
    return providerPoolCandidates(tokens);
  }

  /** Refresh what has gone stale, rank the pool, and log every candidate. */
  async function rankPool(
    pool: readonly ProviderTokenFile[],
    now: number,
  ): Promise<ReturnType<typeof rankClaudeTokenBudgets>> {
    const budgets = await Promise.all(
      pool.map((token) => budgetFor(token, now)),
    );
    const ranking = rankClaudeTokenBudgets(budgets, now);
    for (const line of formatClaudeTokenSelectionLog(ranking)) log(line);
    return ranking;
  }

  /**
   * This token's budget: the snapshot while it is fresh, otherwise one probe.
   *
   * Deliberately not `async`: the in-flight promise is registered before this
   * function returns, so a second selection starting while the first is still
   * waiting joins that probe instead of issuing its own.
   */
  function budgetFor(
    token: ProviderTokenFile,
    now: number,
  ): Promise<ClaudeTokenBudget> {
    const snapshot = snapshots.get(token.label);
    if (snapshot && now - snapshot.observedAtMs <= maxAgeMs) {
      return Promise.resolve(snapshot.budget);
    }
    const pending = inFlight.get(token.label);
    if (pending) return pending;
    const refresh = probe(token, now).finally(() =>
      inFlight.delete(token.label)
    );
    inFlight.set(token.label, refresh);
    return refresh;
  }

  /**
   * One probe, recorded as a snapshot. Never throws: a failure is unknown.
   *
   * Stamped with the `now` the selection was made against rather than a
   * second clock reading, so staleness is always measured on the same time
   * source that decided the refresh was due.
   */
  async function probe(
    token: ProviderTokenFile,
    observedAtMs: number,
  ): Promise<ClaudeTokenBudget> {
    let budget: ClaudeTokenBudget;
    try {
      budget = await probeClaudeTokenBudget(token.value ?? "", {
        label: token.label,
        fetchFn: options.fetchFn,
        timeoutMs: options.timeoutMs,
        url: options.url,
      });
    } catch (error: unknown) {
      // The probe documents that it never throws; if it ever does, the answer
      // is an explicit unknown that ranks last, never an assumed budget.
      budget = {
        known: false,
        label: token.label,
        reason: "network-error",
        detail: error instanceof Error ? error.name : "probe threw",
      };
    }
    snapshots.set(token.label, { budget, observedAtMs });
    return budget;
  }
}

// ---------------------------------------------------------------------------
// What a usage-limit signal tells the pool (Issue #2002)
// ---------------------------------------------------------------------------

/** Five hours in milliseconds: the length of Anthropic's short window. */
const FIVE_HOURS_MS = 5 * 3_600_000;

/**
 * The exhaustion a usage-limit signal records, when it names a credential.
 *
 * A signal written by the health check or the runner says which provider and
 * which credential file ran out and when the window reopens. Read back at the
 * next worker start it is the same fact `recordExhaustion` takes from a
 * usage-limit result: which window is inferred from how far off the reset is,
 * since a five-hour window cannot reopen more than five hours away.
 *
 * @returns The label and window to record, or `null` when the signal is a
 *   GitHub one, belongs to another provider, names no credential, or has
 *   already reset.
 */
export function exhaustionFromUsageSignal(
  signal: RateLimitSignalData,
  nowMs: number,
  providerId: string = CLAUDE_PROVIDER_ID,
): { label: string; windows: ClaudeExhaustedWindow[] } | null {
  if ((signal.kind ?? "github") !== "usage") return null;
  const provider = signal.provider?.trim() || CLAUDE_PROVIDER_ID;
  if (provider !== providerId) return null;
  const label = signal.credentialLabel?.trim() ?? "";
  if (label.length === 0) return null;
  const resetAt = signal.resetEpochMs ??
    (signal.timestamp + signal.waitSeconds) * 1000;
  if (!Number.isFinite(resetAt) || resetAt <= nowMs) return null;
  return { label, windows: [exhaustedWindowFor(resetAt, nowMs)] };
}

/**
 * The window a spent credential's reset names: a five-hour window cannot
 * reopen more than five hours away, so a later reset is the weekly one
 * (Issues #2002, #5973).
 */
export function exhaustedWindowFor(
  resetAt: number,
  nowMs: number,
): ClaudeExhaustedWindow {
  const window: ClaudeBudgetWindowName = resetAt - nowMs > FIVE_HOURS_MS
    ? "seven_day"
    : "five_hour";
  return { window, resetAt };
}

/**
 * Record in the pool the credential an active usage-limit signal names as
 * spent, before start-up ranks the candidates (Issue #2002).
 *
 * Never throws: an unreadable or absent signal, or one that names nothing,
 * leaves the pool exactly as it was and answers `false`. A single-credential
 * host is untouched either way — the pool ranks nothing with fewer than two
 * candidates.
 *
 * @param pool - The process's credential pool.
 * @param workDir - Directory holding `.rate_limit_signal`; `undefined` when
 *   the driver has not resolved one, which records nothing.
 * @returns Whether an exhaustion was recorded.
 */
export async function primeClaudePoolFromUsageSignal(
  pool:
    & Pick<ClaudeCredentialPool, "recordExhaustion">
    & Partial<Pick<ClaudeCredentialPool, "candidateCount">>,
  workDir: string | undefined,
  options: {
    now?: () => number;
    log?: (message: string) => void;
    providerId?: string;
  } = {},
): Promise<boolean> {
  if (!workDir) return false;
  const log = options.log ?? (() => {});
  const now = options.now ?? (() => Date.now());
  try {
    const active = await isRateLimitActive(
      workDir,
      () => Math.floor(now() / 1000),
    );
    if (!active.ok || !active.value.active) return false;
    const signal = await readRateLimitSignal(workDir);
    if (!signal.ok) return false;
    const exhaustion = exhaustionFromUsageSignal(
      signal.value,
      now(),
      options.providerId,
    );
    if (exhaustion === null) {
      await retireUnattributableUsageSignal(
        pool,
        workDir,
        signal.value,
        options.providerId,
        log,
      );
      return false;
    }
    log(
      `${LOG_PREFIX}: the active usage-limit signal names ` +
        `${exhaustion.label} as the spent subscription — recording it ` +
        `before the start-up ranking`,
    );
    pool.recordExhaustion(exhaustion.label, exhaustion.windows);
    return true;
  } catch (error: unknown) {
    log(
      `${LOG_PREFIX}: could not read the usage-limit signal before ` +
        `start-up ranking (continuing without it): ${
          error instanceof Error ? error.message : String(error)
        }`,
    );
    return false;
  }
}

/**
 * Whether a usage signal blames this provider but names no credential file
 * (Issue #2024): the shape every writer produced before Issue #2002.
 *
 * @param signal - The signal as read from the file.
 * @param providerId - The provider this pool serves; defaults to Claude.
 * @returns True for an unlabelled usage signal of this provider.
 */
export function usageSignalNamesNoCredential(
  signal: RateLimitSignalData,
  providerId: string = CLAUDE_PROVIDER_ID,
): boolean {
  if ((signal.kind ?? "github") !== "usage") return false;
  const provider = signal.provider?.trim() || CLAUDE_PROVIDER_ID;
  if (provider !== providerId) return false;
  return (signal.credentialLabel?.trim() ?? "").length === 0;
}

/**
 * Retire a usage signal that cannot say which subscription ran out
 * (Issue #2024).
 *
 * A signal written before Issue #2002 names no credential. On a host with one
 * subscription that is no loss — the signal can only be about that token, so
 * the host-wide pause stands. On a pool of two or more it is a contradiction
 * waiting to happen: start-up ranks the candidates and exports the one with
 * budget, the work loop then honours the unlabelled signal host-wide and
 * exits, and the launcher — which can see the same budget — starts it all
 * again, every few minutes, for the whole window. Mac-Ultra-M2 spent a
 * weekend that way with 58 % of a weekly window unused.
 *
 * Retiring the file hands the question to the cycle-start health check, which
 * probes the token the run actually holds. If that one is spent too, the
 * current writer stamps a properly labelled signal and the next start ranks
 * it last, exactly as Issue #2002 intends.
 *
 * Never throws and never records anything: a pool that cannot say how many
 * candidates it has leaves the signal — and the historical pause — untouched.
 */
async function retireUnattributableUsageSignal(
  pool: Partial<Pick<ClaudeCredentialPool, "candidateCount">>,
  workDir: string,
  signal: RateLimitSignalData,
  providerId: string | undefined,
  log: (message: string) => void,
): Promise<void> {
  if (!usageSignalNamesNoCredential(signal, providerId)) return;
  if (!pool.candidateCount) return;
  const count = await pool.candidateCount();
  if (count < 2) return;
  const cleared = await clearRateLimitSignal(workDir);
  if (!cleared.ok) {
    log(
      `${LOG_PREFIX}: the active usage-limit signal names no credential ` +
        `and could not be retired (the host-wide pause stands): ` +
        cleared.error.message,
    );
    return;
  }
  log(
    `${LOG_PREFIX}: the active usage-limit signal names no credential ` +
      `(written before Issue #2002) — with ${count} subscriptions in the ` +
      `pool it cannot say which one ran out, so it is retired and the ` +
      `start-up health check re-probes the selected one (Issue #2024)`,
  );
}
