// Which asserted value a test change put in place of another, and whether the
// governing issue's quoted text states it (Issue #5786). The superseded-contract
// check in test_change_policy.ts uses this to tell an issue's stated value
// (a conflict with a later base value) from a figure the current rules compute.

import {
  lostStatements,
  maskSource,
  squash,
  statementsByTest,
} from "../../../../worker/deno/lib/test_protection_scan.ts";

/** A replaced statement whose new value the quote states. */
export interface StatedReplacement {
  statement: string; // at the merge base
  replacement: string; // at the head
  skeleton: string;
  positions: number[]; // of the differing literals whose head value is stated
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

type Owned = ReturnType<typeof statementsByTest>[number];

// Pairs each base statement the head replaced with the head statement of the
// same shape that took its place. Unchanged statements are set aside first, in
// their own test and then anywhere in the file (moved), so none is taken for a
// replacement. A replacement comes from the test of the same name; only when
// the head has no such test (renamed or gone) from another one, a test the base
// does not have before one it does.
// SIMPLE-ON-PURPOSE: same-shape statements of one test, or of tests sharing a name, pair by order, as do those of a renamed test and a new one — upgrade when a real review pairs the wrong two
function replacedPairs(
  base: string,
  head: string,
  path: string,
): [lost: string, gained: string][] {
  let lost = statementsByTest(base, path);
  let gained = statementsByTest(head, path);
  const baseTests = new Set(lost.map((s) => s.test));
  const headTests = new Set(gained.map((s) => s.test));
  const pairs: [string, string][] = [];
  // Matches lost with gained statements that have the same key, in order; a
  // statement without a key waits for a later pass.
  const pass = (
    lostKey: (s: Owned) => string | undefined,
    gainedKey: (s: Owned) => string | undefined,
    onMatch: (lost: Owned, gained: Owned) => void = () => {},
  ) => {
    const byKey = Map.groupBy(gained, gainedKey);
    byKey.delete(undefined);
    for (const list of byKey.values()) list.reverse();
    const matched = new Set<Owned>();
    lost = lost.filter((s) => {
      const key = lostKey(s);
      const match = key === undefined ? undefined : byKey.get(key)?.pop();
      if (match === undefined) return true;
      matched.add(match);
      onMatch(s, match);
      return false;
    });
    gained = gained.filter((s) => !matched.has(s));
  };
  const inTest = (s: Owned, key: string) => JSON.stringify([s.test, key]);
  const same = (s: Owned) => inTest(s, squash(s.text));
  pass(same, same);
  pass((s) => squash(s.text), (s) => squash(s.text));

  const shapes = new Map<Owned, string>();
  for (const s of [...lost, ...gained]) {
    shapes.set(s, literalsOf(s.text, path).skeleton);
  }
  const shape = (s: Owned) => shapes.get(s)!;
  const shapeInTest = (s: Owned) => inTest(s, shape(s));
  const replaced = (l: Owned, g: Owned) => pairs.push([l.text, g.text]);
  const orphan = (s: Owned) => headTests.has(s.test) ? undefined : shape(s);
  pass(shapeInTest, shapeInTest, replaced);
  pass(
    orphan,
    (s) => baseTests.has(s.test) ? undefined : shape(s),
    replaced,
  );
  pass(orphan, shape, replaced);
  return pairs;
}

/**
 * Replaced statements (base to head) among `lost` with a changed literal whose
 * head value the quote states. Only the head value is checked: a figure the
 * current rules compute is not stated.
 */
export function statedReplacements(
  lost: readonly string[],
  texts: { base: string; head: string },
  quote: string,
  path: string,
): StatedReplacement[] {
  const wanted = new Set(lost.map(squash));
  const out: StatedReplacement[] = [];
  for (
    const [statement, replacement] of replacedPairs(
      texts.base,
      texts.head,
      path,
    )
  ) {
    if (!wanted.has(squash(statement))) continue;
    const { skeleton, values } = literalsOf(statement, path);
    const after = literalsOf(replacement, path).values;
    const positions = [...values.keys()].filter((i) => {
      const head = after[i];
      return head !== undefined && values[i] !== head && states(quote, head);
    });
    if (positions.length > 0) {
      out.push({ statement, replacement, skeleton, positions });
    }
  }
  return out;
}

/**
 * Whether the base commit really replaced another value: some statement lost
 * from `before` in `after` has the same shape and a different value at one of
 * the replaced positions. An added or reworded assertion is not a change of
 * value.
 */
export function changedValue(
  r: StatedReplacement,
  before: string,
  after: string,
  path: string,
): boolean {
  const old = literalsOf(r.statement, path).values;
  for (const lost of lostStatements(before, [after], [], path)) {
    const { skeleton, values } = literalsOf(lost, path);
    if (
      skeleton === r.skeleton && r.positions.some((i) => values[i] !== old[i])
    ) return true;
  }
  return false;
}
