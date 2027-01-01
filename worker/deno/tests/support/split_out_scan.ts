/**
 * Runs the worker's real PR comment scan (`findPrCommentsToFix`) over one PR's
 * top-level comments, for the babysitter split-out tests (Issue #6517).
 */
import { assert } from "@std/assert";
import {
  findPrCommentsToFix,
  type PrScanOptions,
} from "../../lib/pr_maintenance.ts";
import type { Logger } from "../../types.ts";
import { isPrLiveStateRead } from "./pr_live_state_stub.ts";

export const REPO = "org/repo";
export const PR_NUMBER = 6517;
const BRANCH = "issue-6517-fix";
const HEAD_SHA = "sha6517";
const GITHUB_USER = "vibe-bot";
export const APP_AUTHOR = "fleet-pr-babysitter[bot]";
export const FLEET_ACCOUNT = "fleet-peer";

function makeCapturingLogger() {
  const noop = () => {};
  const infoMessages: string[] = [];
  const logger: Logger = {
    info: (message: string) => {
      infoMessages.push(message);
    },
    warn: noop,
    error: noop,
    debug: noop,
    security: noop,
    skipReason: noop,
    timing: noop,
    scanSummary: noop,
    workerSummary: noop,
  };
  return { logger, infoMessages };
}

function mockGh(
  issueCommentsJson: string,
): (args: string[]) => Promise<string> {
  return (args: string[]): Promise<string> => {
    if (isPrLiveStateRead(args)) return Promise.resolve("OPEN");
    const key = args.join(" ");
    if (key.includes("pr list")) {
      return Promise.resolve(JSON.stringify([
        { number: PR_NUMBER, headRefName: BRANCH, headRefOid: HEAD_SHA },
      ]));
    }
    if (
      key.includes(`issues/${PR_NUMBER}/comments`) && args.includes("--jq")
    ) {
      return Promise.resolve(issueCommentsJson);
    }
    return Promise.resolve("[]");
  };
}

export function issueComment(login: string, id: number, body: string): unknown {
  return { login, id, body, thumbs_up: 0, eyes: 0 };
}

/** Scan one PR's top-level comments through the real entry point. */
export async function scanSplitOut(
  comments: unknown[],
  overrides: Partial<PrScanOptions> = {},
) {
  const { logger, infoMessages } = makeCapturingLogger();
  const result = await findPrCommentsToFix({
    githubUser: GITHUB_USER,
    repos: [REPO],
    logger,
    isRepoAllowed: () => true,
    // The App, the fleet account and alice are authorised commenters, so
    // authorisation alone would make the split-out comment actionable.
    isAuthorisedCommenter: (author) =>
      author === APP_AUTHOR || author === FLEET_ACCOUNT || author === "alice",
    ghCommandFn: mockGh(JSON.stringify(comments)),
    ...overrides,
  });
  assert(result.ok, "scan should succeed");
  return { value: result.value, infoMessages };
}
