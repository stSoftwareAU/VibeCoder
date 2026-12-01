/**
 * Intent revalidation of an approved issue at claim time (Issue #5690).
 *
 * Approved issues can be weeks old, and a clean git merge does not reconcile
 * their intent with behaviour merged since. This is a cheap overlap filter (no
 * AI review): list commits on the default (and milestone) branch dated since
 * the issue was opened (GitHub's `since` filter is by commit date) that touched
 * a file the issue names or INTENT.md. A commit counts as acknowledged only
 * when one line of a trusted owner comment names its `#N` (a ref in the commit
 * subject) or its sha prefix, and that same line carries an authorising word
 * and no negation; the issue body never does. A commit counts as delivered by
 * this issue only when its subject has the `(Issue #N)` title form and is not
 * a revert. It runs on every claim (fresh start and WIP resume) and holds no
 * cached state. A read failure is reported as unverified, never as clear, and
 * so is any partial read (a capped commit page or named files over the limit):
 * those are listed as `incomplete`, which downgrades a clear result to
 * unverified and is shown as INCOMPLETE beside any overlap. Extends #5675
 * (INTENT.md at the trusted base) rather than duplicating it.
 */
import { createMilestoneBranchName } from "./git_branch.ts";
import type { IssueComment } from "./issue_data.ts";
import {
  type OwnerDirectionOptions,
  selectOwnerDirection,
} from "./owner_direction.ts";

export const INTENT_CONTRACT_PATHS: readonly string[] = ["INTENT.md"];
// SIMPLE-ON-PURPOSE: only the first 20 named paths are checked; upgrade when issues routinely name more files than that.
export const MAX_NAMED_PATHS = 20;
// SIMPLE-ON-PURPOSE: one page of 100 commits per path, no pagination; upgrade when a path sees over 100 commits within an issue's lifetime.
export const COMMITS_PER_PATH = 100;

/**
 * Owner decisions are the trusted, non-worker comments, chosen by the
 * owner-direction rule (Issue #3205) with no budget so none is dropped.
 */
export function trustedOwnerCommentBodies(
  comments: readonly IssueComment[],
  options: OwnerDirectionOptions,
): string[] {
  return selectOwnerDirection(comments, {
    ...options,
    maxComments: Number.MAX_SAFE_INTEGER,
    maxTotalChars: Number.MAX_SAFE_INTEGER,
  }).map((c) => c.body);
}

/** Resolves stdout, throws on failure. */
export type GhRunner = (args: string[]) => Promise<string>;

export interface RevalidationRequest {
  repo: string;
  issueNumber: number;
  issueBody: string;
  trustedComments: string[];
  milestoneTitle?: string;
}
export interface BranchHead {
  branch: string;
  sha: string;
}
export interface TouchingCommit {
  branch: string;
  sha: string;
  subject: string;
  paths: string[];
  refs: number[];
}
export type IntentRevalidation =
  | {
    status: "unverified";
    since: string | null;
    reviewed: BranchHead[];
    reasons: string[];
  }
  | {
    status: "clear" | "review";
    since: string;
    reviewed: BranchHead[];
    namedPaths: string[];
    /** Every not-read reason: capped commit pages and unchecked named files. */
    incomplete: string[];
    overlaps: TouchingCommit[];
    acknowledged: TouchingCommit[];
    ownDelivered: TouchingCommit[];
    unaffectedPaths: string[];
  };

const TOKEN_RE = /[A-Za-z0-9_./-]+/g;
const EXT_RE = /\.[A-Za-z0-9]{1,10}$/;
const CAPS_MD_RE = /^[A-Z][A-Z0-9_-]*\.md$/;

/** Extract repo-relative file paths named in untrusted issue text. */
export function extractNamedPaths(
  body: string,
): { paths: string[]; unchecked: string[] } {
  const text = body.replace(/https?:\/\/\S*/g, " ");
  const found = new Set<string>();
  for (const m of text.matchAll(TOKEN_RE)) {
    if (m[0].length > 210) continue;
    let t = m[0];
    let end = t.length;
    while (end > 0 && (t[end - 1] === "." || t[end - 1] === ",")) end--;
    t = t.slice(0, end);
    if (t.startsWith("./")) t = t.slice(2);
    if (t.length === 0 || t.length > 200) continue;
    if (!EXT_RE.test(t)) continue;
    if (!(t.includes("/") || CAPS_MD_RE.test(t))) continue;
    if (t.startsWith("/") || t.includes("//")) continue;
    if (t.split("/").includes("..")) continue;
    if (INTENT_CONTRACT_PATHS.includes(t)) continue;
    found.add(t);
  }
  const sorted = [...found].sort();
  return {
    paths: sorted.slice(0, MAX_NAMED_PATHS),
    unchecked: sorted.slice(MAX_NAMED_PATHS),
  };
}

/** Extract distinct `#N` issue references, ascending. */
export function extractIssueRefs(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(/(?<![\w&])#(\d{1,7})\b/g)) {
    out.add(Number(m[1]));
  }
  return [...out].sort((a, b) => a - b);
}

function firstLine(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.split("\n").map((l) => l.trim()).find((l) => l) ?? "unknown error";
}

class ReadFailure extends Error {}

async function read(
  gh: GhRunner,
  what: string,
  args: string[],
): Promise<string> {
  try {
    return (await gh(args)).trim();
  } catch (e) {
    throw new ReadFailure(`${what} read failed: ${firstLine(e)}`);
  }
}

/** Collect revalidation evidence; never throws. */
export async function collectIntentRevalidation(
  req: RevalidationRequest,
  gh: GhRunner,
): Promise<IntentRevalidation> {
  const reviewed: BranchHead[] = [];
  let since: string | null = null;
  try {
    const created = await read(gh, "issue created_at", [
      "api",
      `repos/${req.repo}/issues/${req.issueNumber}`,
      "--jq",
      ".created_at",
    ]);
    if (!created || Number.isNaN(Date.parse(created))) {
      throw new ReadFailure(
        "issue created_at read failed: empty or invalid date",
      );
    }
    since = created;
    const def = await read(gh, "default branch", [
      "api",
      `repos/${req.repo}`,
      "--jq",
      ".default_branch",
    ]);
    if (!def) throw new ReadFailure("default branch read failed: empty answer");
    const branches = [def];
    if (req.milestoneTitle) {
      branches.push(createMilestoneBranchName(req.milestoneTitle));
    }

    const queried: string[] = [];
    for (const branch of branches) {
      let sha: string;
      try {
        sha = await read(gh, `head of ${branch}`, [
          "api",
          `repos/${req.repo}/commits/${encodeURIComponent(branch)}`,
          "--jq",
          ".sha",
        ]);
      } catch (e) {
        // A milestone branch that does not exist yet has nothing merged to it.
        // GitHub answers a missing branch with a 422 "No commit found for SHA".
        if (
          branch !== def && e instanceof ReadFailure &&
          e.message.includes("No commit found for SHA")
        ) {
          reviewed.push({ branch, sha: "not created yet" });
          continue;
        }
        throw e;
      }
      if (!/^[0-9a-f]{40}$/i.test(sha)) {
        throw new ReadFailure(`head of ${branch} read failed: invalid sha`);
      }
      reviewed.push({ branch, sha });
      queried.push(branch);
    }

    const { paths: namedPaths, unchecked } = extractNamedPaths(req.issueBody);
    const merged = new Map<string, TouchingCommit>();
    const incomplete: string[] = [];
    for (const branch of queried) {
      for (const path of [...namedPaths, ...INTENT_CONTRACT_PATHS]) {
        const out = await read(gh, `commits touching ${path} on ${branch}`, [
          "api",
          `repos/${req.repo}/commits?sha=${encodeURIComponent(branch)}&since=${
            encodeURIComponent(since)
          }&path=${encodeURIComponent(path)}&per_page=${COMMITS_PER_PATH}`,
          "--jq",
          '.[] | .sha + "\t" + (.commit.message | split("\n")[0])',
        ]);
        const lines = out.split("\n").filter((l) => l.trim());
        if (lines.length >= COMMITS_PER_PATH) {
          incomplete.push(
            `more than ${COMMITS_PER_PATH} commits touched ${path} on ${branch}; the rest were not read`,
          );
        }
        for (const line of lines) {
          const tab = line.indexOf("\t");
          const csha = (tab < 0 ? line : line.slice(0, tab)).trim();
          const subject = tab < 0 ? "" : line.slice(tab + 1).trim();
          const key = `${branch}\0${csha}`;
          const existing = merged.get(key);
          if (existing) {
            if (!existing.paths.includes(path)) existing.paths.push(path);
          } else {
            merged.set(key, {
              branch,
              sha: csha,
              subject,
              paths: [path],
              refs: extractIssueRefs(subject),
            });
          }
        }
      }
    }
    const { overlaps, acknowledged, ownDelivered } = classifyTouchingCommits(
      req,
      [
        ...merged.values(),
      ],
    );
    if (unchecked.length > 0) {
      incomplete.push(
        `${unchecked.length} named files over the ${MAX_NAMED_PATHS}-file limit were not checked: ${
          unchecked.join(", ")
        }`,
      );
    }
    if (overlaps.length === 0 && incomplete.length > 0) {
      return { status: "unverified", since, reviewed, reasons: incomplete };
    }
    const touched = new Set(overlaps.flatMap((c) => c.paths));
    return {
      status: overlaps.length > 0 ? "review" : "clear",
      since,
      reviewed,
      namedPaths,
      incomplete,
      overlaps,
      acknowledged,
      ownDelivered,
      unaffectedPaths: namedPaths.filter((p) => !touched.has(p)),
    };
  } catch (e) {
    return {
      status: "unverified",
      since,
      reviewed,
      reasons: [
        e instanceof ReadFailure
          ? e.message
          : `unexpected failure: ${firstLine(e)}`,
      ],
    };
  }
}

const AUTHORISING_STEMS = [
  "supersed",
  "authoris",
  "authoriz",
  "approv",
  "overrid",
  "replac",
];
const NEGATION_WORDS = new Set(["not", "no", "never"]);

/** True when a line authorises a change: a stem present, no negation. */
function isAuthorisingLine(line: string): boolean {
  const lowered = line.toLowerCase().replaceAll("’", "'");
  if (!AUTHORISING_STEMS.some((stem) => lowered.includes(stem))) return false;
  const words = lowered.match(/[a-z']+/g) ?? [];
  return !words.some((w) => NEGATION_WORDS.has(w) || w.endsWith("n't"));
}

/**
 * One trusted line must both name the commit (its `#N` from the subject, not
 * this issue, or its sha prefix) and authorise it; the words cannot be split
 * across lines.
 */
function acknowledges(
  issueNumber: number,
  c: TouchingCommit,
  trustedLines: string[],
): boolean {
  const refs = c.refs.filter((r) => r !== issueNumber);
  const shaPrefix = c.sha.slice(0, 7).toLowerCase();
  return trustedLines.some((line) => {
    if (!isAuthorisingLine(line)) return false;
    const lineRefs = extractIssueRefs(line);
    if (refs.some((r) => lineRefs.includes(r))) return true;
    return c.sha.length >= 7 && line.toLowerCase().includes(shaPrefix);
  });
}

/** Own delivery: the worker's `(Issue #N)` PR-title form, but not a revert. */
function isOwnDelivery(issueNumber: number, subject: string): boolean {
  if (/^revert/i.test(subject)) return false;
  return subject.includes(`(Issue #${issueNumber})`);
}

/** Split touching commits into own-delivered, acknowledged, and overlapping. */
export function classifyTouchingCommits(
  req: RevalidationRequest,
  commits: TouchingCommit[],
): {
  overlaps: TouchingCommit[];
  acknowledged: TouchingCommit[];
  ownDelivered: TouchingCommit[];
} {
  // Only trusted owner comments acknowledge; the issue body may be untrusted.
  const trustedLines = req.trustedComments.flatMap((body) =>
    body.split(/\r?\n/)
  );
  const overlaps: TouchingCommit[] = [];
  const acknowledged: TouchingCommit[] = [];
  const ownDelivered: TouchingCommit[] = [];
  for (const c of commits) {
    if (isOwnDelivery(req.issueNumber, c.subject)) ownDelivered.push(c);
    else if (acknowledges(req.issueNumber, c, trustedLines)) {
      acknowledged.push(c);
    } else overlaps.push(c);
  }
  return { overlaps, acknowledged, ownDelivered };
}

/** One-line record of the revalidation outcome. */
export function intentRevalidationRecordLine(r: IntentRevalidation): string {
  const heads = r.reviewed.length > 0
    ? r.reviewed.map((h) => `${h.branch}@${h.sha.slice(0, 12)}`).join(", ")
    : "no branch head read";
  let line = `Intent revalidation: ${r.status} — reviewed ${heads} — since ${
    r.since ?? "unknown"
  } (issue opened)`;
  if (r.status === "unverified") {
    line += ` — NOT verified: ${r.reasons.join("; ")}`;
  } else {
    line +=
      ` — ${r.overlaps.length} overlapping, ${r.acknowledged.length} acknowledged, ${r.ownDelivered.length} delivered by this issue`;
    if (r.incomplete.length > 0) {
      line += ` — INCOMPLETE: ${r.incomplete.join("; ")}`;
    }
  }
  return line;
}

function bullet(c: TouchingCommit): string {
  return `- \`${c.branch}@${c.sha.slice(0, 12)}\` ${c.subject} — touches ${
    c.paths.map((p) => `\`${p}\``).join(", ")
  }`;
}

/** Markdown for the worker prompt. */
export function renderIntentRevalidation(r: IntentRevalidation): string {
  const out = [intentRevalidationRecordLine(r), ""];
  if (r.status === "unverified") {
    out.push(
      "The intent revalidation could not be completed, so this is not a clearance: " +
        "check recent merges to the named files and INTENT.md yourself before implementing.",
    );
    return out.join("\n");
  }
  if (r.namedPaths.length === 0) {
    out.push("The issue names no file, so only INTENT.md was checked.", "");
  }
  if (r.status === "clear") {
    out.push(
      "No commit dated since the issue was opened touched a named file or INTENT.md " +
        "beyond those acknowledged or delivered, so the issue is actionable as written.",
    );
  } else {
    out.push(
      "Commits dated since the issue was opened touched files it names or INTENT.md. " +
        "Reconcile the issue with them before implementing:",
      "",
      ...r.overlaps.map(bullet),
      "",
      `Scope no listed commit touched: ${
        r.unaffectedPaths.length > 0
          ? r.unaffectedPaths.map((p) => `\`${p}\``).join(", ")
          : "none"
      }`,
    );
  }
  if (r.acknowledged.length > 0) {
    out.push(
      "",
      "Acknowledged (cited by an owner comment):",
      ...r.acknowledged.map(bullet),
    );
  }
  if (r.ownDelivered.length > 0) {
    out.push(
      "",
      "Delivered by this issue earlier:",
      ...r.ownDelivered.map(bullet),
    );
  }
  if (r.incomplete.length > 0) {
    out.push("", `NOT checked: ${r.incomplete.join("; ")}`);
  }
  return out.join("\n");
}

/** Collect, log the record line, and return the rendered section; never throws. */
export async function fetchIntentRevalidation(
  req: RevalidationRequest,
  deps: {
    gh: GhRunner;
    logger: {
      info(msg: string, ctx?: Record<string, unknown>): void;
      warn(msg: string, ctx?: Record<string, unknown>): void;
    };
  },
): Promise<string> {
  const r = await collectIntentRevalidation(req, deps.gh);
  const ctx = { repo: req.repo, issueNumber: req.issueNumber };
  const line = intentRevalidationRecordLine(r);
  if (r.status === "unverified") deps.logger.warn(line, ctx);
  else deps.logger.info(line, ctx);
  return renderIntentRevalidation(r);
}
