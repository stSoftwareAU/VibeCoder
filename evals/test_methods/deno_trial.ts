/**
 * The Deno half of the property-testing trial (Issue #5949). Run by hand from
 * outside the repository, never by CI. Results and commands are in
 * docs/TEST-METHOD-TRIALS.md.
 */
import fc from "fast-check";
const ROOT = Deno.args[0]; // absolute path of worker/deno
const { parseEtimeToSeconds } = await import(`${ROOT}/lib/pid_guard.ts`);
const L = await import(`${ROOT}/lib/lifecycle_ledger.ts`);
const RUNS = 200, SEEDS = 20;
// ---- subject 1: elapsed time, as ps(1) prints it: [[dd-]hh:]mm:ss
const p2 = (n: number) => String(n).padStart(2, "0");
const render = (t: number) => {
  const d = Math.floor(t / 86400),
    h = Math.floor(t / 3600) % 24,
    m = Math.floor(t / 60) % 60,
    s = t % 60;
  return d
    ? `${d}-${p2(h)}:${p2(m)}:${p2(s)}`
    : h
    ? `${p2(h)}:${p2(m)}:${p2(s)}`
    : `${p2(m)}:${p2(s)}`;
};
type Etime = (s: string) => number | null;
const wrap =
  (f: (x: string, r: number | null) => number | null): Etime => (x) =>
    f(x, parseEtimeToSeconds(x));
const etime: Record<string, Etime> = {
  correct: parseEtimeToSeconds,
  "day is 84,600 s": wrap((x, r) =>
    r === null ? r : r - 1800 * Number(x.match(/^(\d+)-/)?.[1] ?? 0)
  ),
  "days limited to two digits": wrap((x, r) => /^\d{3,}-/.test(x) ? null : r),
  "hours limited to one digit": wrap((x, r) =>
    /^[12]\d:\d\d:\d\d$/.test(x) ? null : r
  ),
  "last second of an hour lost": wrap((x, r) => /59:59$/.test(x) ? r! - 1 : r),
};
const MAX = 400 * 86400;
const holdsE = (f: Etime) => (t: number) => f(render(t)) === t;
// ---- subject 2: replaying ledger appends keeps the first of each event, in order
const ev = (id: number, at: number) =>
  L.buildLifecycleEvent({
    kind: "outcome",
    assignmentId: `3f2c9a1e-4b5d-4c6e-8f70-1a2b3c4d5e${p2(id)}`,
    runId: "r",
    host: "h",
    repo: "o/r",
    issueNumber: 1,
    recordedAt: new Date(1.7e12 + at * 1000).toISOString(),
    outcome: "pr_opened",
    prNumber: 1,
  });
type Ev = ReturnType<typeof ev>;
type Read = (e: Ev[]) => Promise<Ev[]>;
const file = await Deno.makeTempFile();
const real: Read = async (es) => {
  await Deno.writeTextFile(file, "");
  for (const e of es) await L.appendLifecycleEvent(file, e);
  return await L.readLifecycleLedger(file);
};
const ledger: Record<string, Read> = {
  correct: real,
  "drops adjacent repeats only": (es) =>
    Promise.resolve(es.filter((e, i) => e.eventKey !== es[i - 1]?.eventKey)),
  "keeps the last copy": (es) =>
    Promise.resolve([...new Map(es.map((e) => [e.eventKey, e])).values()]),
  "forgets after 8 distinct events": (es) => {
    const seen: string[] = [];
    return Promise.resolve(es.filter((e) => {
      if (seen.includes(e.eventKey)) return false;
      seen.push(e.eventKey);
      if (seen.length > 8) seen.shift();
      return true;
    }));
  },
};
const holdsL = (f: Read) => async (ids: number[]) => {
  const es = ids.map((id, i) => ev(id, i));
  const got = await f(es);
  const want: number[] = [];
  ids.forEach((id, i) => {
    if (ids.indexOf(id) === i) want.push(i);
  });
  return JSON.stringify(got.map((e) => e.recordedAt)) ===
    JSON.stringify(want.map((i) => es[i]!.recordedAt));
};
function mulberry32(a: number) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Row = {
  subject: string;
  defect: string;
  method: string;
  caught: string;
  ms: number;
  example?: string;
};
const rows: Row[] = [];
async function measure(
  subject: string,
  defect: string,
  method: string,
  seeds: number,
  run: (seed: number) => Promise<string | null>,
) {
  let n = 0, ex: string | undefined;
  const t = performance.now();
  for (let s = 1; s <= seeds; s++) {
    const r = await run(s);
    if (r !== null) {
      n++;
      ex ??= r;
    }
  }
  rows.push({
    subject,
    defect,
    method,
    caught: `${n}/${seeds}`,
    ms: +((performance.now() - t) / seeds).toFixed(1),
    example: ex,
  });
}
const table =
  <T>(xs: T[], ok: (x: T) => boolean | Promise<boolean>) => async () => {
    for (const x of xs) if (!await ok(x)) return JSON.stringify(x);
    return null;
  };
async function lib<T>(
  arb: fc.Arbitrary<T>,
  ok: (x: T) => boolean | Promise<boolean>,
  seed: number,
  bias: boolean,
) {
  const r = await fc.check(fc.asyncProperty(arb, async (x) => await ok(x)), {
    seed,
    numRuns: RUNS,
    ...(bias ? {} : { unbiased: true }),
  });
  return r.failed
    ? `${
      JSON.stringify(r.counterexample![0])
    } (seed ${r.seed}, path ${r.counterexamplePath}, ${r.numShrinks} shrinks)`
    : null;
}
for (const [d, f] of Object.entries(etime)) {
  const ok = holdsE(f);
  await measure(
    "etime",
    d,
    "examples in the suite",
    1,
    table([330, 5400, 216000, 0, 86400], (t) =>
      f(
        ({
          330: "05:30",
          5400: "1:30:00",
          216000: "2-12:00:00",
          0: "00:00",
          86400: "1-00:00:00",
        } as Record<number, string>)[t]!,
      ) === t),
  );
  await measure(
    "etime",
    d,
    "boundary table",
    1,
    table([
      0,
      1,
      59,
      60,
      3599,
      3600,
      35999,
      36000,
      86399,
      86400,
      863999,
      864000,
      8639999,
      8640000,
    ], ok),
  );
  await measure("etime", d, "seeded loop", SEEDS, async (s) => {
    const r = mulberry32(s);
    return await table(
      Array.from({ length: RUNS }, () => Math.floor(r() * MAX)),
      ok,
    )();
  });
  await measure(
    "etime",
    d,
    "fast-check, no bias",
    SEEDS,
    (s) => lib(fc.integer({ min: 0, max: MAX }), ok, s, false),
  );
  await measure(
    "etime",
    d,
    "fast-check, default bias",
    SEEDS,
    (s) => lib(fc.integer({ min: 0, max: MAX }), ok, s, true),
  );
  const edge = fc.oneof(
    fc.integer({ min: 0, max: MAX }),
    fc.tuple(
      fc.constantFrom(60, 3600, 36000, 86400, 8640000),
      fc.integer({ min: 1, max: 24 }),
      fc.integer({ min: -1, max: 1 }),
    ).map(([u, k, o]) => u * k + o),
  );
  await measure(
    "etime",
    d,
    "fast-check, named edges",
    SEEDS,
    (s) => lib(edge, ok, s, true),
  );
}
for (const [d, f] of Object.entries(ledger)) {
  const ok = holdsL(f);
  await measure("ledger", d, "examples in the suite", 1, table([[1, 1]], ok));
  await measure(
    "ledger",
    d,
    "boundary table",
    1,
    table([[], [1], [1, 1], [1, 2, 1], [1, 2, 2, 1, 3]], ok),
  );
  await measure("ledger", d, "seeded loop", SEEDS, async (s) => {
    const r = mulberry32(s);
    return await table(
      Array.from(
        { length: RUNS },
        () =>
          Array.from(
            { length: Math.floor(r() * 13) },
            () => Math.floor(r() * 100),
          ),
      ),
      ok,
    )();
  });
  await measure(
    "ledger",
    d,
    "fast-check, default bias",
    SEEDS,
    (s) =>
      lib(
        fc.array(fc.integer({ min: 0, max: 99 }), { maxLength: 12 }),
        ok,
        s,
        true,
      ),
  );
  await measure(
    "ledger",
    d,
    "fast-check, named edges",
    SEEDS,
    (s) =>
      lib(
        fc.array(fc.integer({ min: 0, max: 11 }), { maxLength: 30 }),
        ok,
        s,
        true,
      ),
  );
}
for (const r of rows) {
  console.log(
    [r.subject, r.defect, r.method, r.caught, r.ms, r.example ?? ""].join(
      " | ",
    ),
  );
}
