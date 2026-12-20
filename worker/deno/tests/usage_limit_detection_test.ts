/**
 * Tests for Max-subscription usage-limit detection and reset parsing
 * (Issue #4315).
 *
 * A usage limit (5-hour / weekly window on a subscription) is not a rate
 * limit: the right response is to stop spending until the window resets —
 * no model fallback, no issue blame. These tests pin the vocabulary the
 * worker recognises and the reset-time parsing.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";
import {
  detectRateLimit,
  detectRunInterrupted,
  detectUsageLimit,
  parseUsageLimitReset,
} from "../lib/claude_executor.ts";

Deno.test("usage limit - recognises the Claude Code subscription messages", () => {
  for (
    const message of [
      "Claude usage limit reached. Your limit will reset at 3pm (Australia/Sydney).",
      "Claude AI usage limit reached|1787040000",
      "You've hit your limit · resets 3am",
      "You've hit your session limit · resets 1:50pm (UTC)",
      "You have hit your usage limit for this 5-hour window",
      "5-hour limit reached · resets 3am",
      "Weekly limit reached — resets Tuesday",
      "You're out of extra usage",
    ]
  ) {
    assertEquals(detectUsageLimit(message), true, message);
  }
});

Deno.test("usage limit - does not fire on ordinary output or plain rate limits", () => {
  for (
    const message of [
      "Implemented the limit check in the parser",
      "Rate limit exceeded, please try again",
      "429 Too Many Requests",
      "the weekly report is done",
      "",
    ]
  ) {
    assertEquals(detectUsageLimit(message), false, message);
  }
});

Deno.test("usage limit - only the tail is scanned, so a discussion earlier in the transcript is ignored", () => {
  const body = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  const early = "Claude usage limit reached\n" + body;
  assertEquals(detectUsageLimit(early), false);
  const late = body + "\nClaude usage limit reached";
  assertEquals(detectUsageLimit(late), true);
});

Deno.test("usage limit - parses an epoch suffix, an am/pm clock, and a 24h clock into the next future time", () => {
  const now = Date.UTC(2026, 7, 18, 1, 0, 0); // 01:00Z
  // Epoch suffix (the CLI's machine-readable form).
  assertEquals(
    parseUsageLimitReset("Claude AI usage limit reached|1787040000", now),
    1787040000 * 1000,
  );
  // "resets 3am" — next 03:00 in the local zone (test forces UTC).
  const three = parseUsageLimitReset(
    "You've hit your limit · resets 3am",
    now,
    "UTC",
  );
  assertEquals(three, Date.UTC(2026, 7, 18, 3, 0, 0));
  // A time already past today rolls to tomorrow.
  const midnight = parseUsageLimitReset("resets at 12am", now, "UTC");
  assertEquals(midnight, Date.UTC(2026, 7, 19, 0, 0, 0));
  // 24h clock with minutes.
  const t = parseUsageLimitReset("Your limit will reset at 14:30", now, "UTC");
  assertEquals(t, Date.UTC(2026, 7, 18, 14, 30, 0));
  // Unparseable → null (caller falls back to a default wait).
  assertEquals(parseUsageLimitReset("You've hit your limit", now), null);
});

Deno.test("usage limit - the CLI's 'session limit' line is a usage limit, not the rate-limit ladder (Issue #1665)", () => {
  const line = "You've hit your session limit · resets 1:50pm (UTC)";
  assertEquals(detectUsageLimit(line), true);
  // The short-backoff ladder must not be the branch taken.
  assertEquals(detectRateLimit(line).isRateLimited, false);
});

Deno.test("usage limit - a bare clock with an explicit zone resolves in that zone (Issue #1665)", () => {
  const now = Date.UTC(2026, 7, 18, 1, 0, 0); // 01:00Z
  // Host zone deliberately not UTC: the message's own `(UTC)` must win.
  assertEquals(
    parseUsageLimitReset(
      "You've hit your session limit · resets 1:50pm (UTC)",
      now,
      "Australia/Sydney",
    ),
    Date.UTC(2026, 7, 18, 13, 50, 0),
  );
});

Deno.test("rate limit - overloaded/529 are now primary rate-limit (short-backoff) matches", () => {
  assert(detectRateLimit("API error: overloaded_error").isPrimary);
  assert(detectRateLimit("HTTP 529 Overloaded").isPrimary);
});

// ---------------------------------------------------------------------------
// Issue #108 — detectRunInterrupted: a run cut off before finishing
// ---------------------------------------------------------------------------

Deno.test("detectRunInterrupted - matches the GRQ#4138 quality-gate status line", () => {
  assert(detectRunInterrupted(
    "Quality gate is still running (it re-clones sibling repos on a >24h " +
      "cache miss). I'll pick up as soon as it finishes.",
  ));
});

Deno.test("detectRunInterrupted - matches assorted in-progress phrasings", () => {
  for (
    const s of [
      "I will continue once the build completes.",
      "Still building the container, one moment.",
      "Let me pick this up after the tests pass.",
      "The run ran out of time before I could finish.",
      "I haven't finished yet — will resume shortly.",
      "quality checks are still running",
      "I am not done yet.",
      "The run is not complete.",
      "The migration is not done yet.",
      "Not done: tests are still running.",
    ]
  ) {
    assert(detectRunInterrupted(s), `expected interrupted: ${s}`);
  }
});

Deno.test("detectRunInterrupted - does NOT match a genuine analysis conclusion", () => {
  for (
    const s of [
      "Here is my analysis of the issue. The fix is to add a null check.",
      "No change is needed because the behaviour is already correct.",
      "I reviewed the code and recommend splitting the function.",
      "The root cause is a race condition in the cache layer.",
      "Not done: the measurement itself; no workflow dispatched.",
      "**Not done:** no schema change and no migration.",
      "**Not done**: no workflow dispatched.",
      "Not complete: production measurement requires AWS read access.",
      "",
    ]
  ) {
    assertEquals(detectRunInterrupted(s), false, `must not match: ${s}`);
  }
});

Deno.test("detectRunInterrupted - is tail-only (an early mention that recovered does not count)", () => {
  const output = "Still cloning the repo...\n" + "done.\n".repeat(20) +
    "Applied the fix and committed.";
  assertEquals(detectRunInterrupted(output), false);
});

Deno.test("detectRunInterrupted - a finished answer ending in a Not done: line is not interrupted (Issue #5707)", () => {
  // GRQ-AutoTrader#6387 run vibe-mx5n8tmk (Mac-Ultra-M2): the transcript ended
  // subtype=success, so the run finished. Its closing "Not done:" line lists
  // the work it deliberately left out; that is a summary, not interruption.
  const answer = [
    "**Decision for you:** one of these has to happen before **23 December 2026**, when the 23 November reads start expiring:",
    "",
    "1. Merge `milestone/verification-follow-ups` into `Develop`, then run:",
    "   ```sh",
    "   gh workflow run owner-read-check.yml --ref Develop -f dpl_gap_date=2026-11-23",
    "   ```",
    '2. Or run the "How to measure" steps in that record somewhere with AWS read access to `broker-observations`, or with an agent key that can read the live portfolio.',
    "",
  ];
  const finishedTail = [
    ...answer,
    "Not done: the measurement itself (pre-market, regular and after-hours counts, largest gaps and over-five-minute intervals); `./quality.sh`, the reviewers and the PR-summary check (there was no diff); no workflow dispatched.",
  ].join("\n");
  assertEquals(detectRunInterrupted(finishedTail), false);

  // Positive control: the same answer closing on a genuine in-progress line
  // is still interrupted, so the Not done: exemption does not blind the guess.
  const interruptedTail = [
    ...answer,
    "Not done yet — the quality gate is still running.",
  ].join("\n");
  assertEquals(detectRunInterrupted(interruptedTail), true);
});

Deno.test("detectRunInterrupted - a finished answer with a Not done heading is not interrupted (Issue #6037)", () => {
  // GRQ-AutoTrader#8409 run vibe-mxtyb3gl-43ed7a (Mac-Ultra-M2): the transcript
  // ended subtype=success with a section headed "**Not done or still open**".
  // A heading is a label for the work left out, like the Not done: label.
  const answer = [
    "- Ran `cargo test -p grq-lambda` separately: 3,290 passed, 0 failed.",
    "- **Standards:** no violations.",
    "",
  ];
  const items = [
    "- **AWS Emulator checks:** not run here; PR Quality in CI has to run them.",
    "- **Deployed account:** nothing was checked against one; #8805 owns that.",
  ];
  for (
    const heading of [
      "**Not done or still open**",
      "**Not done**",
      "__Not finished__",
      "## Not done or still open",
      "### Not complete",
      "**Not done or still open:**",
    ]
  ) {
    const tail = [...answer, heading, ...items].join("\n");
    assertEquals(detectRunInterrupted(tail), false, `heading: ${heading}`);
  }

  // Positive controls: in-progress prose still reads as interrupted, whether
  // or not it follows a heading.
  for (
    const line of [
      "Not done yet — the quality gate is still running.",
      "**Not done yet** — I'll continue once the build finishes.",
      "The fix is not done.",
    ]
  ) {
    const tail = [...answer, "**Not done or still open**", line].join("\n");
    assertEquals(detectRunInterrupted(tail), true, `line: ${line}`);
  }
});

Deno.test("usage limit - an exhausted provider balance (HTTP 402) is a usage limit, not a task failure (Issue #2613)", () => {
  for (
    const message of [
      "API Error: 402 Insufficient Balance",
      'API Error: 402 {"error":{"message":"Insufficient Balance"}}',
      "402 Payment Required",
      "Your credit balance is too low to access the Anthropic API.",
      "Error: insufficient credits on this account",
    ]
  ) {
    assertEquals(detectUsageLimit(message), true, message);
  }
  // A token count or line number that happens to be 402 is not a refusal.
  for (
    const message of [
      "Read 402 lines from lib/foo.ts",
      "Updated the balance sheet report",
    ]
  ) {
    assertEquals(detectUsageLimit(message), false, message);
  }
});
