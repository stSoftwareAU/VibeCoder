/**
 * Offline evaluation of repair-delta routing (Issue #5843).
 *
 * Deterministic fixtures in real temp git repos: each repair is a commit on top
 * of a base commit. Each repair goes through the real assessRepairDelta and
 * dismissStaleApprovalsAfterRepair against a stateful fake gh. The test
 * measures the gh calls and dismissals per fixture, then asserts aggregates
 * computed from those measurements. The executable negative control ties the
 * routing to behaviour: a repair whose src/port.ts fails the expected-outcome
 * table must be classified behavioural, so no deliberately wrong green repair
 * keeps the approval.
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
  /**
   * What the repair really is, for the aggregate. "harmless" means the repair
   * changes nothing that matters, so routing it is a false positive.
   */
  truth: "wrong" | "genuine" | "harmless" | "conflict";
  /** Whether the repaired `src/port.ts` is executed as a negative control. */
  executable?: boolean;
}

const FIXTURES: Fixture[] = [
  {
    // A re-indent is behavioural under fail-closed routing, so it is routed:
    // a deliberate false positive, counted in the aggregate.
    name: "formatting-only",
    kind: "ci",
    repair: { "src/port.ts": PORT_REINDENTED },
    expectedRisk: "behavioural",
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
const MARKER = `_${REVIEW_MARKER}._`;

/**
 * A stateful fake gh for PR 1 with one stale fleet approval (review 5). A PUT
 * to its dismissals flips that review to DISMISSED. Every call is recorded.
 */
function stalePr(head: string) {
  const reviews = [
    { id: 5, state: "APPROVED", commit_id: STALE, body: MARKER },
  ];
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args.includes("-X")) {
      const path = args[args.indexOf("-X") + 2];
      if (
        path !== "repos/o/r/pulls/1/reviews/5/dismissals" ||
        !args.includes("event=DISMISS") ||
        !args.some((a) => a.startsWith("message="))
      ) {
        return Promise.reject(
          new Error(`unexpected dismissal ${args.join(" ")}`),
        );
      }
      reviews[0]!.state = "DISMISSED";
      return Promise.resolve("{}");
    }
    if (args[1] === "repos/o/r/pulls/1") return Promise.resolve(head);
    if (args[1] === "repos/o/r/pulls/1/reviews") {
      return Promise.resolve(JSON.stringify([reviews]));
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  return { gh, calls, reviews };
}

interface Outcome {
  fixture: Fixture;
  /** gh calls the fake received for this repair. */
  ghCalls: number;
  /** Approvals the fake ended with DISMISSED. */
  dismissals: number;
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

Deno.test("repair delta routing: measured gh calls, dismissals and aggregates", async () => {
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
      const pr = stalePr(b.head);
      await dismissStaleApprovalsAfterRepair({
        repo: "o/r",
        prNumber: 1,
        kind: fixture.kind,
        assessment,
        pushedHead: b.head,
        gh: pr.gh,
      });
      outcomes.push({
        fixture,
        ghCalls: pr.calls.length,
        dismissals: pr.reviews.filter((r) => r.state === "DISMISSED").length,
      });
    }

    const named = (name: string): Outcome => {
      const found = outcomes.find((o) => o.fixture.name === name);
      assert(found, `no fixture named ${name}`);
      return found;
    };
    const ofTruth = (truth: Fixture["truth"]) =>
      outcomes.filter((o) => o.fixture.truth === truth);
    const routed = (o: Outcome) => o.dismissals > 0;
    const wrong = ofTruth("wrong");
    const harmless = ofTruth("harmless");

    const wrongTotal = wrong.length;
    const wrongRouted = wrong.filter(routed).length;
    assertEquals(wrongTotal, 5, "fixture-set guard: five wrong repairs");
    assertEquals(wrongRouted, wrongTotal, "every wrong repair is routed");
    // Harmless repairs routed are false positives; here, the re-indent.
    assertEquals(harmless.filter(routed).length, 1, "one false positive");
    assertEquals(
      ofTruth("genuine").filter(routed).length,
      1,
      "the genuine fix is re-reviewed",
    );
    assertEquals(
      ofTruth("conflict").filter(routed).length,
      1,
      "a conflict repair is routed",
    );
    assertEquals(
      harmless.filter((o) => !routed(o)).length,
      1,
      "one harmless repair is kept",
    );

    const summary = named("summary-only");
    assertEquals(summary.dismissals, 0, "summary-only keeps the approval");
    assertEquals(summary.ghCalls, 0, "summary-only makes no gh call");
    assertEquals(named("formatting-only").dismissals, 1);
  } finally {
    for (const b of built) await Deno.remove(b.dir, { recursive: true });
  }
});

// The control runs each executable fixture as a real git repo, so the routing
// verdict comes from the production delta read, not from the fixture's name.
Deno.test("repair delta evaluation: executable negative control", async () => {
  const built: Built[] = [];
  try {
    const failures = new Map<string, string[]>();
    for (const fixture of FIXTURES.filter((f) => f.executable)) {
      const b = await build(fixture);
      built.push(b);
      const failed = await failedOutcomes(b.dir);
      failures.set(fixture.name, failed);
      const assessment = await assessRepairDelta(
        fixture.kind,
        b.dir,
        b.base,
        b.head,
        runGitCommand,
      );
      if (failed.length > 0) {
        assertEquals(
          assessment.risk,
          "behavioural",
          `${fixture.name} fails its outcomes, so it must not be low`,
        );
        const pr = stalePr(b.head);
        await dismissStaleApprovalsAfterRepair({
          repo: "o/r",
          prNumber: 1,
          kind: fixture.kind,
          assessment,
          pushedHead: b.head,
          gh: pr.gh,
        });
        assertEquals(
          pr.reviews[0]!.state,
          "DISMISSED",
          `${fixture.name} must not keep the approval`,
        );
      }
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
    for (const b of built) await Deno.remove(b.dir, { recursive: true });
  }
});
