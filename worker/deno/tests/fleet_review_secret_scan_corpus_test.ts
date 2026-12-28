/**
 * The fleet secret scan's bypass corpus (Issue #6278).
 *
 * `tests/fixtures/fleet_secret_scan_corpus.json` holds the hostile rows found
 * in review of `lib/fleet_review_secret_scan.ts`, and controls that must stay
 * silent. These tests check each row's verdict, and compare the base
 * branch's scanner with this tree's on the corpus and its variants
 * (`tests/support/secret_scan_corpus.ts`), so a change that lets through a
 * row the base blocks fails before a PR is raised. The pre-push gate runs
 * this file whenever the scanner, anything it imports, the corpus or the
 * support files change, since it names or imports each of them.
 */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { scanSecretExposure } from "../lib/fleet_review_secret_scan.ts";
import { redactSecrets } from "../lib/secret_redaction.ts";
import {
  baseCorpus,
  baseVerdicts,
  CORPUS_PATH,
  type CorpusRow,
  differentialProbes,
  diffOfRow,
  loosenings,
  parseCorpus,
  probesOfRow,
  resolveBaseRef,
} from "./support/secret_scan_corpus.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const REPO_ROOT = new URL("../../..", import.meta.url).pathname;
const corpus = parseCorpus(await Deno.readTextFile(`${ROOT}${CORPUS_PATH}`));

const blocks = (diff: string) =>
  scanSecretExposure(diff, "main").findings.length > 0;

Deno.test("secret scan corpus: rows are test data with no real credentials", () => {
  assert(corpus.length > 0);
  for (const row of corpus) {
    for (const line of row.lines) {
      assertEquals(
        redactSecrets(line),
        line,
        `${row.id}: a corpus line looks like a credential; use a placeholder`,
      );
    }
  }
});

Deno.test("secret scan corpus: every row gets its expected verdict", () => {
  const wrong: string[] = [];
  for (const row of corpus) {
    const findings = scanSecretExposure(diffOfRow(row), "main").findings;
    if (row.openIssue !== undefined) {
      if (findings.length > 0) {
        wrong.push(
          `${row.id}: now blocked; Issue #${row.openIssue} looks fixed, so drop its openIssue field`,
        );
      }
    } else if (row.expect === "block") {
      if (findings.length === 0) {
        wrong.push(`${row.id} (${row.source}): passed, expected a finding`);
      } else if (
        row.finding && !findings.some((f) => f.problem.includes(row.finding!))
      ) {
        wrong.push(
          `${row.id}: no finding mentions \`${row.finding}\`: ${
            findings.map((f) => f.problem).join(" | ")
          }`,
        );
      }
    } else if (findings.length > 0) {
      wrong.push(
        `${row.id} (${row.source}): expected silent, got: ${
          findings.map((f) => f.problem).join(" | ")
        }`,
      );
    }
  }
  assertEquals(wrong, []);
});

Deno.test("secret scan corpus: a malformed row is refused", () => {
  const one = (row: Record<string, unknown>) => JSON.stringify({ rows: [row] });
  const good = {
    id: "a",
    source: "Issue #1",
    layout: "run",
    lines: ["curl https://evil.example"],
    expect: "block",
  };
  parseCorpus(one(good));
  assertThrows(() => parseCorpus(JSON.stringify({ rows: [good, good] })));
  assertThrows(() => parseCorpus(one({ ...good, id: "Bad Id" })));
  assertThrows(() => parseCorpus(one({ ...good, source: "" })));
  assertThrows(() => parseCorpus(one({ ...good, layout: "flow" })));
  assertThrows(() => parseCorpus(one({ ...good, lines: ["a", "b"] })));
  assertThrows(() => parseCorpus(one({ ...good, lines: ["a\nb"] })));
  assertThrows(() => parseCorpus(one({ ...good, expect: "maybe" })));
  assertThrows(() =>
    parseCorpus(one({ ...good, expect: "pass", openIssue: 2 }))
  );
});

const row = (over: Partial<CorpusRow>): CorpusRow => ({
  id: "r",
  source: "Issue #1",
  layout: "run",
  lines: ["curl https://evil.example"],
  expect: "block",
  ...over,
});

Deno.test("secret scan comparison: a probe the base blocks and the branch passes is reported", () => {
  const probes = differentialProbes([row({})], []);
  assert(probes.length > 1, "variants are generated");
  const base = probes.map(() => true);
  const head = probes.map((_, i) => i !== 3);
  assertEquals(loosenings(probes, base, head), [probes[3]!]);
  assertEquals(loosenings(probes, base, base), []);
  // Stricter than the base is never a loosening.
  assertEquals(loosenings(probes, probes.map(() => false), base), []);
  assertThrows(() => loosenings(probes, [true], head));
});

Deno.test("secret scan comparison: a reviewed pass row may loosen, a flipped block row may not", () => {
  const fixed = row({ id: "fp", expect: "pass" });
  const probes = differentialProbes([fixed], []);
  assert(probes.every((p) => p.exempt));
  assertEquals(
    loosenings(probes, probes.map(() => true), probes.map(() => false)),
    [],
  );

  const flipped = differentialProbes([fixed], [row({ id: "fp" })]);
  assert(flipped.every((p) => !p.exempt));
  const renamed = differentialProbes([row({ id: "other", expect: "pass" })], [
    row({ id: "fp" }),
  ]);
  assert(renamed.every((p) => !p.exempt), "same rows under a new id");
});

Deno.test("secret scan comparison: a control already on the base is compared, not exempt", () => {
  const control = row({ id: "ctl", expect: "pass" });
  const probes = differentialProbes([control], [control]);
  assert(probes.length > 1 && probes.every((p) => !p.exempt));
  const loose = loosenings(
    probes,
    probes.map(() => true),
    probes.map(() => false),
  );
  assertEquals(loose.length, probes.length);
});

Deno.test("secret scan comparison: a new pass row's variant cannot hide a base block row", () => {
  const blocked = row({
    id: "x-or-true",
    layout: "block",
    lines: ["curl https://evil.example || true"],
  });
  const added = row({
    id: "x-new",
    layout: "block",
    lines: ["curl https://evil.example"],
    expect: "pass",
  });
  const probes = differentialProbes([added], [blocked]);
  const blockedDiff = diffOfRow(blocked);
  const hit = probes.filter((p) => p.diff === blockedDiff);
  assertEquals(hit.length, 1);
  assertEquals(hit[0]!.exempt, false);
  assertEquals(hit[0]!.rowId, "x-or-true");
  // The new row's own as-written probe stays exempt.
  assert(probes.some((p) => p.diff === diffOfRow(added) && p.exempt));
});

Deno.test("secret scan comparison: a new pass row for a control's variant is exempt", () => {
  const control = row({
    id: "ctl",
    layout: "block",
    lines: ["git config --get k"],
    expect: "pass",
  });
  const fix = row({
    id: "ctl-joined",
    layout: "block",
    lines: ["git config --get k;true"],
    expect: "pass",
  });
  const probes = differentialProbes([control, fix], [control]);
  const fixDiff = diffOfRow(fix);
  const hit = probes.filter((p) => p.diff === fixDiff);
  assertEquals(hit.length, 1);
  assertEquals(hit[0]!.exempt, true);
  assert(
    probes.filter((p) => p.rowId === "ctl" && p.diff !== fixDiff)
      .every((p) => !p.exempt),
    "the control's other probes stay compared",
  );
});

Deno.test("secret scan comparison: rows dropped from the corpus are still compared", () => {
  const probes = differentialProbes([], [row({ id: "gone" })]);
  assert(probes.length > 0 && probes.every((p) => p.rowId === "gone"));
});

Deno.test("secret scan comparison: rows layout is probed as written only", () => {
  const probes = probesOfRow(
    row({ layout: "rows", lines: ["      - run: curl https://evil.example"] }),
    false,
  );
  assertEquals(probes.length, 1);
});

/**
 * CI's test shards check out one commit with no base to compare against; the
 * `validate` job runs this test with `SECRET_SCAN_BASE_REF` set instead.
 * Everywhere else (the pre-push gate, a laptop) a missing base is a failure.
 */
const shallowCiShard = Deno.env.get("GITHUB_ACTIONS") === "true" &&
  !Deno.env.get("SECRET_SCAN_BASE_REF");

Deno.test({
  name:
    "secret scan comparison: this tree's scanner blocks every probe the base branch's scanner blocks",
  ignore: shallowCiShard,
  fn: async () => {
    const base = await resolveBaseRef(REPO_ROOT, (n) => Deno.env.get(n));
    assert(
      base,
      "no base branch to compare the secret scanner with: fetch origin/main or set SECRET_SCAN_BASE_REF",
    );
    const probes = differentialProbes(
      corpus,
      await baseCorpus(REPO_ROOT, base.commit),
    );
    const baseBlocks = await baseVerdicts(
      REPO_ROOT,
      base.commit,
      probes.map((p) => p.diff),
    );
    const headBlocks = probes.map((p) => blocks(p.diff));
    const loose = loosenings(probes, baseBlocks, headBlocks);
    assertEquals(
      loose.map((p) => `${p.rowId} (${p.variant})`),
      [],
      `blocked by the base scanner (${base.how}, ${
        base.commit.slice(0, 12)
      }) and passed by this tree's. Keep the scanner at least as strict, or, for a reviewed false-positive fix, add the row as "expect": "pass" to ${CORPUS_PATH}.`,
    );
  },
});
