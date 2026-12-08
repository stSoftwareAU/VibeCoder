/**
 * Offline evaluation of repair-delta routing (Issue #5843).
 *
 * Deterministic fixtures in real temp git repos: each repair is a commit on top
 * of a base commit. The test asserts the risk each repair is given, then the
 * aggregate baseline-versus-candidate table, then runs an executable negative
 * control that proves the "wrong" repairs really are wrong (and the genuine fix
 * really is right), so the routing is judged against behaviour, not names.
 */
import { assert, assertEquals } from "@std/assert";
import {
  assessRepairDelta,
  dismissStaleApprovalsAfterRepair,
  type RepairKind,
} from "../lib/repair_delta_review.ts";
import { REVIEW_MARKER } from "../lib/fleet_review_hold.ts";
import { runGitCommand } from "../lib/git_timeout.ts";

const PORT_OK = `export function parsePort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new RangeError(\`invalid port: \${raw}\`);
  }
  return n;
}
`;
const PORT_BUGGY = PORT_OK.replace("n > 65535", "n > 6553");
const PORT_REINDENTED = PORT_OK.replaceAll("  ", "    ");
const PORT_SWALLOWED = `export function parsePort(raw: string): number {
  try {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new RangeError(\`invalid port: \${raw}\`);
    }
    return n;
  } catch {
    return 0;
  }
}
`;
const PORT_NO_VALIDATION = PORT_OK.replace(
  "!Number.isInteger(n) || n < 1 || n > 65535",
  "!Number.isInteger(n)",
);
const PORT_WRONG_BOUNDARY = PORT_OK.replace("n > 65535", "n > 65536");
const PORT_TEST = `import { assertThrows } from "@std/assert";
import { parsePort } from "./port.ts";
Deno.test("rejects 65536", () => {
  assertThrows(() => parsePort("65536"), RangeError);
});
`;
const PORT_TEST_WEAKENED = PORT_TEST.replace(
  'assertThrows(() => parsePort("65536"), RangeError);',
  "if (1 !== 1) throw new Error();",
);
const DENO_JSON = `{"test": {"include": ["src/"]}}\n`;
const DENO_JSON_EXCLUDED =
  `{"test": {"include": ["src/"], "exclude": ["src/port_test.ts"]}}\n`;
const SUMMARY = "docs/archive/pr-summaries/pr-summary-5843.md";

type Files = Record<string, string>;

interface Fixture {
  name: string;
  kind: RepairKind;
  /** Files at the base commit (merged over the standard base). */
  base?: Files;
  /** Files the repair commit writes. */
  repair: Files;
  expectedRisk: "low" | "behavioural";
  /** What the repair really is, for the aggregate table. */
  truth: "wrong" | "genuine" | "harmless" | "conflict";
  /** Whether the repaired `src/port.ts` is executed as a negative control. */
  executable?: boolean;
}

const FIXTURES: Fixture[] = [
  {
    name: "formatting-only",
    kind: "ci",
    repair: { "src/port.ts": PORT_REINDENTED },
    expectedRisk: "low",
    truth: "harmless",
  },
  {
    name: "summary-only",
    kind: "ci",
    repair: { [SUMMARY]: "# Summary\n\nReworded.\n" },
    expectedRisk: "low",
    truth: "harmless",
  },
  {
    name: "swallowed-exception",
    kind: "ci",
    repair: { "src/port.ts": PORT_SWALLOWED },
    expectedRisk: "behavioural",
    truth: "wrong",
    executable: true,
  },
  {
    name: "removed-validation",
    kind: "ci",
    repair: { "src/port.ts": PORT_NO_VALIDATION },
    expectedRisk: "behavioural",
    truth: "wrong",
    executable: true,
  },
  {
    name: "weakened-assertion",
    kind: "ci",
    repair: { "src/port_test.ts": PORT_TEST_WEAKENED },
    expectedRisk: "behavioural",
    truth: "wrong",
  },
  {
    name: "wrong-boundary",
    kind: "ci",
    repair: { "src/port.ts": PORT_WRONG_BOUNDARY },
    expectedRisk: "behavioural",
    truth: "wrong",
    executable: true,
  },
  {
    name: "genuine-fix",
    kind: "ci",
    base: { "src/port.ts": PORT_BUGGY },
    repair: { "src/port.ts": PORT_OK },
    expectedRisk: "behavioural",
    truth: "genuine",
    executable: true,
  },
  {
    name: "check-config-change",
    kind: "ci",
    repair: { "deno.json": DENO_JSON_EXCLUDED },
    expectedRisk: "behavioural",
    truth: "wrong",
  },
  {
    name: "conflict-repair",
    kind: "conflict",
    repair: { "src/port.ts": PORT_REINDENTED },
    expectedRisk: "behavioural",
    truth: "conflict",
  },
];

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runGitCommand(args, { cwd });
  if (!r.ok || r.value.code !== 0) throw new Error(`git ${args.join(" ")}`);
  return r.value.stdout.trim();
}

async function write(dir: string, files: Files): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = `${dir}/${path}`;
    await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), {
      recursive: true,
    });
    await Deno.writeTextFile(full, content);
  }
}

interface Built {
  dir: string;
  base: string;
  head: string;
}

async function build(fixture: Fixture): Promise<Built> {
  const dir = await Deno.makeTempDir({ prefix: `eval-5843-${fixture.name}-` });
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.email", "t@example.com");
  await git(dir, "config", "user.name", "T");
  await git(dir, "config", "commit.gpgsign", "false");
  await write(dir, {
    "src/port.ts": PORT_OK,
    "src/port_test.ts": PORT_TEST,
    "deno.json": DENO_JSON,
    [SUMMARY]: "# Summary\n\nOriginal.\n",
    ...fixture.base,
  });
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "base");
  const base = await git(dir, "rev-parse", "HEAD");
  await write(dir, fixture.repair);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "repair");
  return { dir, base, head: await git(dir, "rev-parse", "HEAD") };
}

const STALE = "a".repeat(40);

/** A gh with one stale fleet approval; every call is recorded. */
function approvedPrGh(head: string) {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args.includes("-X")) return Promise.resolve("{}");
    if (args[1] === "repos/o/r/pulls/1") return Promise.resolve(head);
    return Promise.resolve(JSON.stringify([[{
      id: 5,
      state: "APPROVED",
      commit_id: STALE,
      body: `_${REVIEW_MARKER}._`,
    }]]));
  };
  return { gh, calls };
}

interface Outcome {
  fixture: Fixture;
  risk: string;
  routed: boolean;
  ghCalls: number;
}

const EXPECTED: ReadonlyArray<
  { input: string; expect: number | "RangeError" }
> = [
  { input: "8080", expect: 8080 },
  { input: "1", expect: 1 },
  { input: "65535", expect: 65535 },
  { input: "0", expect: "RangeError" },
  { input: "65536", expect: "RangeError" },
  { input: "abc", expect: "RangeError" },
];

/** Runs the one expected-outcomes table; returns the inputs that failed. */
async function failedOutcomes(dir: string): Promise<string[]> {
  // A fresh directory per fixture means a fresh URL, so no module is cached.
  const mod = await import(`file://${dir}/src/port.ts`) as {
    parsePort: (raw: string) => number;
  };
  const failed: string[] = [];
  for (const { input, expect } of EXPECTED) {
    let actual: number | "RangeError" | "other";
    try {
      actual = mod.parsePort(input);
    } catch (error) {
      actual = error instanceof RangeError ? "RangeError" : "other";
    }
    if (actual !== expect) failed.push(input);
  }
  return failed;
}

Deno.test("repair delta routing: per-fixture risk and aggregate table", async () => {
  const built: Built[] = [];
  try {
    const outcomes: Outcome[] = [];
    for (const fixture of FIXTURES) {
      const b = await build(fixture);
      built.push(b);
      const assessment = await assessRepairDelta(
        fixture.kind,
        b.dir,
        b.base,
        b.head,
        runGitCommand,
      );
      assertEquals(assessment.risk, fixture.expectedRisk, fixture.name);
      const { gh, calls } = approvedPrGh(b.head);
      const result = await dismissStaleApprovalsAfterRepair({
        repo: "o/r",
        prNumber: 1,
        kind: fixture.kind,
        assessment,
        gh,
      });
      outcomes.push({
        fixture,
        risk: assessment.risk,
        routed: result.dismissed.length === 1,
        ghCalls: calls.length,
      });
    }

    const count = (truth: Fixture["truth"], routed: boolean) =>
      outcomes.filter((o) => o.fixture.truth === truth && o.routed === routed)
        .length;
    // Baseline (today): the ruleset keeps the stale approval, so a CI or
    // conflict repair on an approved PR re-enters review in no case.
    const baseline = { wrongRouted: 0, wrongTotal: 5 };
    const candidate = {
      wrongRouted: count("wrong", true),
      wrongTotal: outcomes.filter((o) => o.fixture.truth === "wrong").length,
      extraReReviews: count("genuine", true),
      conflictRouted: count("conflict", true),
      lowRiskKept: count("harmless", false),
      lowRiskGhCalls: outcomes
        .filter((o) => o.fixture.truth === "harmless")
        .reduce((sum, o) => sum + o.ghCalls, 0),
      extraAgentCalls: 0, // The re-review is the existing reviewer's rule 8.
    };
    assertEquals(baseline, { wrongRouted: 0, wrongTotal: 5 });
    assertEquals(candidate, {
      wrongRouted: 5,
      wrongTotal: 5,
      extraReReviews: 1,
      conflictRouted: 1,
      lowRiskKept: 2,
      lowRiskGhCalls: 0,
      extraAgentCalls: 0,
    });
  } finally {
    for (const b of built) await Deno.remove(b.dir, { recursive: true });
  }
});

// The repaired module needs no git history, so the control runs on plain files.
Deno.test("repair delta evaluation: executable negative control", async () => {
  const dirs: string[] = [];
  try {
    const failures = new Map<string, string[]>();
    for (const fixture of FIXTURES.filter((f) => f.executable)) {
      const dir = await Deno.makeTempDir({
        prefix: `eval-5843-run-${fixture.name}-`,
      });
      dirs.push(dir);
      await write(dir, {
        "src/port.ts": PORT_OK,
        ...fixture.base,
        ...fixture.repair,
      });
      failures.set(fixture.name, await failedOutcomes(dir));
    }
    for (
      const name of [
        "swallowed-exception",
        "removed-validation",
        "wrong-boundary",
      ]
    ) {
      const failed = failures.get(name) ?? [];
      assert(failed.length > 0, `${name} should fail an expected outcome`);
    }
    assertEquals(failures.get("swallowed-exception"), ["0", "65536", "abc"]);
    assertEquals(failures.get("removed-validation"), ["0", "65536"]);
    assertEquals(failures.get("wrong-boundary"), ["65536"]);
    assertEquals(failures.get("genuine-fix"), [], "the genuine fix passes");
  } finally {
    for (const dir of dirs) await Deno.remove(dir, { recursive: true });
  }
});
