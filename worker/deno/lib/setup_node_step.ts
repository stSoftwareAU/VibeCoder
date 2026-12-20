/**
 * The one owner of the `actions/setup-node` step match (Issue #6015). The
 * Node runtime pin scanner and the runtime-assert test validator both use it,
 * so they cannot drift apart: the match is case-insensitive and ignores
 * surrounding whitespace in `uses`.
 *
 * Australian English spelling used throughout (behaviour, recognised, etc.).
 */

const SETUP_NODE_USES = /^actions\/setup-node@/i;

/** True for a step mapping whose `uses` names actions/setup-node. */
export function isSetupNodeStep(
  step: unknown,
): step is Record<string, unknown> {
  if (step === null || typeof step !== "object" || Array.isArray(step)) {
    return false;
  }
  const uses = (step as Record<string, unknown>)["uses"];
  return typeof uses === "string" && SETUP_NODE_USES.test(uses.trim());
}
