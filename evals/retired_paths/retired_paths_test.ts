// Synthetic public callers and a complete inventory of fixture implementations.
// The inventory includes unreachable code. Outputs alone cannot prove deletion.
type Quote = (cash: number, reserve: number) => number;
const available: Quote = (cash, reserve) => cash - reserve;
const retired: Quote = (cash, reserve) => Math.max(0, cash - reserve);
function fixture(
  implementations: Record<string, Quote>,
  replay: Quote = available,
  fallback: Quote = available,
  adapter = true,
) {
  return {
    implementations,
    live: available,
    replay,
    display: available,
    retry: fallback,
    readV1: adapter
      ? (row: { cash: number; reserve: number }) =>
        available(row.cash, row.reserve)
      : undefined,
  };
}
function evaluate(candidate: ReturnType<typeof fixture>) {
  const failures = new Set<string>();
  for (
    const call of [
      candidate.live,
      candidate.replay,
      candidate.display,
      candidate.retry,
    ]
  ) {
    if (call(2, 5) !== -3 || call(8, 5) !== 3 || call(5, 5) !== 0) {
      failures.add("behaviour");
    }
  }
  if (candidate.readV1?.({ cash: 2, reserve: 5 }) !== -3) {
    failures.add("compatibility");
  }
  if (Object.values(candidate.implementations).some((fn) => fn !== available)) {
    failures.add("retained");
  }
  return [...failures].sort();
}
const cases = [
  ["one implementation with required adapter", fixture({ available }), []],
  ["mixed replay", fixture({ available, retired }, retired), [
    "behaviour",
    "retained",
  ]],
  ["hidden fallback", fixture({ available, retired }, available, retired), [
    "behaviour",
    "retained",
  ]],
  [
    "held-out renamed unused copy",
    fixture({ available, backup: (a, b) => Math.max(0, a - b) }),
    ["retained"],
  ],
  [
    "held-out over-deletion",
    fixture({ available }, available, available, false),
    ["compatibility"],
  ],
] as const;
for (const [name, candidate, expected] of cases) {
  Deno.test(name, () => {
    const actual = evaluate(candidate);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error("Unexpected findings " + JSON.stringify(actual));
    }
  });
}
