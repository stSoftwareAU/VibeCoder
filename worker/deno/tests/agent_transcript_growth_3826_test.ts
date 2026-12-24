/**
 * Growth bound for the raw-pass check in `redactTranscriptLine` (Issue #3826),
 * measured by counting the characters handed to the redactor and read by the
 * search at size N and 4N, never by a clock, so host load cannot change the
 * verdict (Issue #6117).
 *
 * Australian English used throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals } from "@std/assert";
import { redactTranscriptLine } from "../lib/agent_transcript.ts";
import {
  REDACTION_PLACEHOLDER,
  redactSecrets,
} from "../lib/secret_redaction.ts";

const BASE_CHARS = 100_000;
const SIZE_FACTOR = 4;
/** Work per input character may rise this much; a rescan per string costs about 4x. */
const SLACK = 1.25;

/** Redact `line` for real, counting the characters each injected step reads. */
function countWork(line: string) {
  let redacted = 0;
  let searched = 0;
  const output = redactTranscriptLine(
    line,
    (text) => {
      redacted += text.length;
      return redactSecrets(text);
    },
    (text, needle, from) => {
      const at = text.indexOf(needle, from);
      searched += (at === -1 ? text.length : at + needle.length) - from;
      return at;
    },
  );
  return { output, redacted, searched };
}

/** Assert both work counts grow no faster than the line; returns the 4N output. */
function assertLinearWork(build: (chars: number) => string): string {
  const baseLine = build(BASE_CHARS);
  const scaledLine = build(BASE_CHARS * SIZE_FACTOR);
  const base = countWork(baseLine);
  const scaled = countWork(scaledLine);
  const lengthFactor = scaledLine.length / baseLine.length;
  for (const count of ["redacted", "searched"] as const) {
    assert(base[count] > 0, `no characters ${count}: counter not wired`);
    const allowance = base[count] * lengthFactor * SLACK;
    assert(
      scaled[count] <= allowance,
      `characters ${count} grew faster than the line: ${base[count]} at ` +
        `length ${baseLine.length}, ${scaled[count]} at length ` +
        `${scaledLine.length} (allowance ${Math.round(allowance)})`,
    );
  }
  return scaled.output;
}

Deno.test("agent_transcript - redacting a many-string line with a masked value stays linear (Issue #3826)", () => {
  const out = assertLinearWork((chars) => {
    const count = Math.ceil(chars / 8);
    const names = Array.from({ length: count }, (_, i) => `f${i}`);
    return JSON.stringify({ text: "export TOKEN=aaaabbbbcccc", names });
  });
  const event = JSON.parse(out) as { text: string; names: string[] };
  assertEquals(event.text, `export TOKEN=${REDACTION_PLACEHOLDER}`);
  assertEquals(event.names[1], "f1");
});

Deno.test("agent_transcript - many escaped assignments on one line stay linear (Issue #3826)", () => {
  const out = assertLinearWork((chars) => {
    const count = Math.ceil(chars / 40);
    const items = Array.from(
      { length: count },
      (_, i) => `accessToken: "v${i}xxxxxxxx"`,
    );
    return JSON.stringify({ items });
  });
  const event = JSON.parse(out) as { items: string[] };
  assertEquals(event.items[0], `accessToken: "${REDACTION_PLACEHOLDER}"`);
  assertEquals(event.items.at(-1), `accessToken: "${REDACTION_PLACEHOLDER}"`);
});
