// Which asserted value a test change put in place of another, and whether the
// governing issue's quoted text states it (Issue #5786). The superseded-contract
// check in test_change_policy.ts uses this to tell an issue's stated value
// (a conflict with a later base value) from a figure the current rules compute.

import {
  lostStatements,
  maskSource,
  squash,
} from "../../../../worker/deno/lib/test_protection_scan.ts";

/** A replaced statement whose new value the quote states. */
export interface StatedReplacement {
  statement: string; // at the merge base
  replacement: string; // at the head
  skeleton: string;
  position: number; // of the differing literal in both statements
}

type Value = number | string;

// A number, a one-line string (its inside is blanked in the masked code) or a
// boolean.
const LITERAL = /(?<![\w$.])-?\d[\w.]*|(["'`]) *\1|\b(?:true|false)\b/gi;
const NUMBER = /^-?\d+(?:\.\d+)?(?=(?:n|[iuf]\d+|[iu]size)?$)/;
const QUOTED_NUMBER = /(?<![\w.#])-?\d[\d_]*(?:,\d{3})*(?:\.\d+)?/g;
// "one" is left out: in prose it is usually a pronoun, not a value.
const NUMBER_WORDS: ReadonlyMap<string, number> = new Map([
  ["zero", 0],
  ["two", 2],
  ["three", 3],
  ["four", 4],
  ["five", 5],
  ["six", 6],
  ["seven", 7],
  ["eight", 8],
  ["nine", 9],
  ["ten", 10],
  ["eleven", 11],
  ["twelve", 12],
]);

// The statement with each literal blanked out, and the literal values in order.
function literalsOf(
  statement: string,
  path: string,
): { skeleton: string; values: Value[] } {
  const { text, code } = maskSource(statement, path);
  const raw = text.join("\n");
  const masked = code.join("\n");
  let skeleton = "";
  let last = 0;
  const values: Value[] = [];
  for (const m of masked.matchAll(LITERAL)) {
    const at = m.index;
    const literal = raw.slice(at, at + m[0].length);
    skeleton += raw.slice(last, at) + "\u0000";
    last = at + m[0].length;
    values.push(valueOf(literal, m[1]));
  }
  skeleton += raw.slice(last);
  return { skeleton: squash(skeleton), values };
}

function valueOf(literal: string, quote: string | undefined): Value {
  if (quote !== undefined) {
    return literal.slice(1, -1).replace(/\s+/g, " ").trim();
  }
  const stripped = literal.replace(/_/g, "");
  if (/^(?:true|false)$/i.test(stripped)) return stripped.toLowerCase();
  const number = NUMBER.exec(stripped);
  return number ? Number(number[0]) : stripped;
}

// Whether the quote states the value: a number among its figures or number
// words, or a string or boolean found as a whole word.
function states(quote: string, value: Value): boolean {
  if (typeof value === "number") {
    const figures = new Set<number>();
    for (const m of quote.matchAll(QUOTED_NUMBER)) {
      figures.add(Number(m[0].replace(/[_,]/g, "")));
    }
    for (const word of quote.toLowerCase().matchAll(/[a-z]+/g)) {
      const n = NUMBER_WORDS.get(word[0]);
      if (n !== undefined) figures.add(n);
    }
    return figures.has(value);
  }
  const collapsed = quote.replace(/\s+/g, " ").trim();
  if (value === "") return false;
  for (
    let at = collapsed.indexOf(value);
    at >= 0;
    at = collapsed.indexOf(value, at + 1)
  ) {
    const before = collapsed[at - 1] ?? "";
    const after = collapsed[at + value.length] ?? "";
    if (!/\w/.test(before) && !/\w/.test(after)) return true;
  }
  return false;
}

/**
 * Replaced statements (base to head) whose head value the quote states. Only
 * the head value is checked: a figure the current rules compute is not stated.
 */
export function statedReplacements(
  lost: readonly string[],
  texts: { base: string; head: string },
  quote: string,
  path: string,
): StatedReplacement[] {
  const gained = lostStatements(texts.head, [texts.base], [], path);
  const gainedBySkeleton = new Map<string, string[]>();
  for (const statement of gained) {
    const { skeleton } = literalsOf(statement, path);
    const list = gainedBySkeleton.get(skeleton) ?? [];
    list.push(statement);
    gainedBySkeleton.set(skeleton, list);
  }
  const out: StatedReplacement[] = [];
  for (const statement of lost) {
    const before = literalsOf(statement, path);
    // SIMPLE-ON-PURPOSE: pairs by order within a file, not by test name — upgrade when a real review pairs the wrong two
    const replacement = gainedBySkeleton.get(before.skeleton)?.shift();
    if (replacement === undefined) continue;
    const after = literalsOf(replacement, path);
    for (let position = 0; position < before.values.length; position++) {
      const head = after.values[position];
      if (
        head !== undefined && before.values[position] !== head &&
        states(quote, head)
      ) {
        out.push({
          statement,
          replacement,
          skeleton: before.skeleton,
          position,
        });
        break;
      }
    }
  }
  return out;
}

/**
 * Whether the base commit really replaced another value: some statement lost
 * from `before` in `after` has the same shape and a different value at the
 * replaced position. An added or reworded assertion is not a change of value.
 */
export function changedValue(
  r: StatedReplacement,
  before: string,
  after: string,
  path: string,
): boolean {
  const old = literalsOf(r.statement, path).values[r.position];
  for (const lost of lostStatements(before, [after], [], path)) {
    const { skeleton, values } = literalsOf(lost, path);
    if (skeleton === r.skeleton && values[r.position] !== old) return true;
  }
  return false;
}
