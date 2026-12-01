/**
 * Test support for the claim-point PR state re-read (Issue #1774).
 *
 * Every PR pass now asks `gh pr view --json state,mergeable` before its first
 * write (Issues #1774, #2307), so
 * a fixture whose `gh` stub answers nothing reports `UNKNOWN` and the pass
 * correctly stands down. A fixture that means "this PR is open" has to say so,
 * and this is where it says it — once, rather than in forty test files.
 *
 * The predicate itself lives beside the call it recognises, in
 * `lib/pr_live_state.ts`, so the fixtures and the real argv cannot drift.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

export { isPrLiveStateRead } from "../../lib/pr_live_state.ts";
import {
  isPrLiveStateRead,
  OPEN_CONFLICTING_PR_PAYLOAD,
} from "../../lib/pr_live_state.ts";

/**
 * Wrap a test `gh` stub so the claim-point read reports an open PR.
 *
 * It answers the whole payload, `mergeable` included (Issue #2307): a bare
 * `"OPEN"` reads as an unknown verdict, which the merge-conflict drain skips.
 *
 * @param inner - The fixture's own stub; defaults to one that returns "".
 * @returns A stub that answers the state read and delegates everything else.
 */
export function openPrGh(
  inner: (args: string[]) => Promise<string> = () => Promise.resolve(""),
): (args: string[]) => Promise<string> {
  return (args: string[]) =>
    isPrLiveStateRead(args)
      ? Promise.resolve(OPEN_CONFLICTING_PR_PAYLOAD)
      : inner(args);
}

/**
 * A `gh` stub that answers the claim-point read and records every call, so a
 * write to a PR the pass should have skipped is visible.
 *
 * @param calls - Collector every call's argv is appended to.
 * @param state - What the read reports: either a bare state string, or the
 *   `{"mergeable":…,"state":…}` payload `--json state,mergeable` returns
 *   (Issue #2307).
 */
export function recordingStateGh(
  calls: string[][],
  state: string,
): (args: string[]) => Promise<string> {
  return (args: string[]) => {
    calls.push(args);
    return isPrLiveStateRead(args)
      ? Promise.resolve(state)
      : Promise.resolve("");
  };
}

/**
 * The `reviewHold` seam for drain fixtures that never report
 * `CHANGES_REQUESTED` (Issue #5697).
 *
 * The option is required, so every drain fixture passes one. This one rejects:
 * a fixture that reaches it by accident fails loudly rather than passing for
 * the wrong reason.
 *
 * @returns A rejected promise naming the mistake.
 */
export function reviewHoldNeverCalled(): Promise<never> {
  return Promise.reject(
    new Error("reviewHold must not be called: no change request"),
  );
}

/**
 * The recorded `gh` calls that write to a PR — a comment, a label, a reaction.
 *
 * Read-only calls are excluded, so an empty result is the assertion
 * "this PR received nothing".
 */
export function prWriteCalls(calls: readonly string[][]): string[][] {
  return calls.filter((args) =>
    args.includes("--body") || args.includes("--add-label") ||
    args.includes("--remove-label") ||
    (args[0] === "api" && args.includes("-X"))
  );
}
