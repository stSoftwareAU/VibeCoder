/**
 * Tests for the pre-existing whole-gate failure decision (Issue #1852).
 *
 * A repository whose own quality check is red on its default branch used to
 * fail every run at `quality_gate` and record a host health failure, even
 * though the worker's own diagnostics said the failure predated the run.
 * `decidePreExistingGateFailure` is the check-agnostic comparison that tells
 * the two apart: same checks red, same output → pre-existing; a new check or
 * a new line → the run owns it.
 *
 * Australian English spelling used throughout (behaviour, colour, etc.).
 */

import { assertEquals } from "@std/assert";
import {
  decidePreExistingGateFailure,
  type FailedCheck,
  failedChecks,
  normaliseGateOutputLines,
} from "../lib/baseline_gate.ts";
import { normaliseLogExcerpt } from "../lib/auto_fix_attempt_tracker.ts";

const RED =
  "repo check: workflows must carry one version comment everywhere\n" +
  "  .github/workflows/ci.yml:12 version-comment-drift";

function check(name: string, output: string): FailedCheck {
  return { name, output };
}

// ---------------------------------------------------------------------------
// failedChecks
// ---------------------------------------------------------------------------

Deno.test("failedChecks - keeps only FAILED checks with their output", () => {
  const result = failedChecks([
    { name: "deno tests", status: "PASSED", output: "ok" },
    { name: "repo check", status: "FAILED", output: RED },
    { name: "markdownlint", status: "SKIPPED" },
  ]);
  assertEquals(result, [{ name: "repo check", output: RED }]);
});

Deno.test("failedChecks - a FAILED check with no recorded output yields an empty string", () => {
  assertEquals(failedChecks([{ name: "mermaid", status: "FAILED" }]), [
    { name: "mermaid", output: "" },
  ]);
});

// ---------------------------------------------------------------------------
// normaliseGateOutputLines
// ---------------------------------------------------------------------------

Deno.test("normaliseGateOutputLines - drops blank lines, timing lines and durations", () => {
  const lines = normaliseGateOutputLines(
    "check failed in 12.4s\n\n  ⏱  repo check: 3.1s\n  indented   detail  \n",
  );
  assertEquals(lines, [
    "check failed in <duration>",
    "indented detail",
  ]);
});

Deno.test("normaliseGateOutputLines - compact Deno durations compare as pre-existing", () => {
  const baselineOutput = "FAILED | 17451 passed | 2 failed (1m43s)";
  const currentOutput = "FAILED | 17451 passed | 2 failed (2m14s)";
  const baselineLines = normaliseGateOutputLines(baselineOutput);
  const currentLines = normaliseGateOutputLines(currentOutput);

  assertEquals(baselineLines, [
    "FAILED | 17451 passed | 2 failed (<duration>)",
  ]);
  assertEquals(currentLines, baselineLines);

  const decision = decidePreExistingGateFailure(
    { passed: false, failedChecks: [check("deno tests", baselineOutput)] },
    [check("deno tests", currentOutput)],
  );
  assertEquals(decision.preExisting, true);
  assertEquals(decision.reason, "pre_existing");
  assertEquals(decision.newLines, []);
});

Deno.test("normaliseGateOutputLines - changed failure counts and diagnostics remain new output", () => {
  const baselineOutput =
    "FAILED | 17451 passed | 2 failed (1m43s)\nerror: test A";
  const currentOutput =
    "FAILED | 17451 passed | 3 failed (2m14s)\nerror: test B";
  const decision = decidePreExistingGateFailure(
    { passed: false, failedChecks: [check("deno tests", baselineOutput)] },
    [check("deno tests", currentOutput)],
  );

  assertEquals(decision.preExisting, false);
  assertEquals(decision.reason, "new_output");
  assertEquals(decision.newLines, [
    "deno tests: FAILED | 17451 passed | 3 failed (<duration>)",
    "deno tests: error: test B",
  ]);
});

Deno.test("normaliseGateOutputLines - compound durations and existing formats normalise", () => {
  const pairs: Array<[string, string]> = [
    ["test finished (1h2m3s)", "test finished (4h5m6s)"],
    ["test finished (1h 2m 3s)", "test finished (4h 5m 6s)"],
    ["test finished (2m14s)", "test finished (3m21s)"],
    ["test finished (2m 14s)", "test finished (3m 21s)"],
    ["test finished in 12.4s", "test finished in 18.6s"],
    ["test finished in 12,4ms", "test finished in 18,6ms"],
    ["test finished in 12µs", "test finished in 18µs"],
    ["test finished in 12us", "test finished in 18us"],
    ["test finished in 12ns", "test finished in 18ns"],
    ["test finished in 2m", "test finished in 3m"],
  ];
  for (const [baseline, current] of pairs) {
    assertEquals(
      normaliseGateOutputLines(baseline),
      normaliseGateOutputLines(current),
      `${baseline} vs ${current}`,
    );
  }
});

Deno.test("normaliseGateOutputLines - pytest clock suffix after a duration compares as pre-existing", () => {
  const baselineOutput = "1 failed, 2 passed in 72.12s (0:01:12)";
  const currentOutput = "1 failed, 2 passed in 75.12s (0:01:15)";
  assertEquals(
    normaliseGateOutputLines(currentOutput),
    normaliseGateOutputLines(baselineOutput),
  );

  const decision = decidePreExistingGateFailure(
    { passed: false, failedChecks: [check("pytest", baselineOutput)] },
    [check("pytest", currentOutput)],
  );
  assertEquals(decision.preExisting, true);
  assertEquals(decision.reason, "pre_existing");
  assertEquals(decision.newLines, []);
});

Deno.test("normaliseGateOutputLines - Maven clock elapsed times compare as pre-existing", () => {
  const pairs: Array<[string, string]> = [
    ["Total time:  01:15 min", "Total time:  02:03 min"],
    ["Total time:  02:03 h", "Total time:  03:04 h"],
  ];
  for (const [baseline, current] of pairs) {
    assertEquals(
      normaliseGateOutputLines(baseline),
      normaliseGateOutputLines(current),
      `${baseline} vs ${current}`,
    );
  }
});

Deno.test("normaliseGateOutputLines - source locations, timestamps and counts stay in the comparison", () => {
  const pairs: Array<[string, string]> = [
    ["src/app.ts:12:5 error", "src/app.ts:13:5 error"],
    ["at 12:30:45 server started", "at 12:31:45 server started"],
    ["src/app.ts:12:05 min", "src/app.ts:13:05 min"],
    [
      "1 failed, 2 passed in 75.12s (0:01:15)",
      "2 failed, 2 passed in 75.12s (0:01:15)",
    ],
  ];
  for (const [baseline, current] of pairs) {
    const same = normaliseGateOutputLines(baseline).join("\n") ===
      normaliseGateOutputLines(current).join("\n");
    assertEquals(same, false, `${baseline} vs ${current} must differ`);
  }

  const decision = decidePreExistingGateFailure(
    {
      passed: false,
      failedChecks: [
        check(
          "pytest",
          "FAILED tests/a.py::test_x\n1 failed, 2 passed in 72.12s (0:01:12)",
        ),
      ],
    },
    [
      check(
        "pytest",
        "FAILED tests/a.py::test_y\n1 failed, 2 passed in 75.12s (0:01:15)",
      ),
    ],
  );
  assertEquals(decision.preExisting, false);
  assertEquals(decision.reason, "new_output");
});

Deno.test("normaliseGateOutputLines - clock-format matching handles hostile digits and whitespace", () => {
  const spacedRun = "1:11 ".repeat(20000) + "x";
  const padded = "1:11" + " ".repeat(50000) + "x";
  const digitRun = "9".repeat(50000) + ":11 min";
  const trailingRun = "1s (".repeat(20000) + "x";
  const trailingDigits = "1s (" + "9".repeat(50000) + ":11";

  assertEquals(normaliseGateOutputLines(spacedRun), [spacedRun]);
  assertEquals(normaliseGateOutputLines(padded), ["1:11 x"]);
  assertEquals(normaliseGateOutputLines(digitRun), [digitRun]);
  assertEquals(normaliseGateOutputLines(trailingRun), [
    "<duration> (".repeat(20000) + "x",
  ]);
  assertEquals(normaliseGateOutputLines(trailingDigits), [
    "<duration> (" + "9".repeat(50000) + ":11",
  ]);
});

Deno.test("normaliseGateOutputLines - duration matching handles hostile digits and whitespace", () => {
  const digitRun = "9".repeat(50000);
  const whitespaceRun = "1m ".repeat(20000) + "x";

  assertEquals(normaliseGateOutputLines(`${digitRun}!`), [`${digitRun}!`]);
  const normalisedWhitespace = normaliseGateOutputLines(whitespaceRun);
  assertEquals(normalisedWhitespace.length, 1);
  assertEquals(normalisedWhitespace[0]?.endsWith("x"), true);
});

Deno.test("normalisers agree that overlapping duration formats are volatile", () => {
  const pairs: Array<[string, string]> = [
    [
      "FAILED | 17451 passed | 2 failed (1m43s)",
      "FAILED | 17451 passed | 2 failed (2m14s)",
    ],
    ["finished (1h2m3s)", "finished (4h5m6s)"],
    ["finished (2m 14s)", "finished (3m 21s)"],
    ["finished in 12.4s", "finished in 18.6s"],
  ];
  for (const [baseline, current] of pairs) {
    assertEquals(
      normaliseGateOutputLines(baseline),
      normaliseGateOutputLines(current),
      `baseline gate: ${baseline} vs ${current}`,
    );
    assertEquals(
      normaliseLogExcerpt(baseline),
      normaliseLogExcerpt(current),
      `auto-fix tracker: ${baseline} vs ${current}`,
    );
  }
});

Deno.test("normaliseGateOutputLines - masks secrets so a cached baseline compares with a live run", () => {
  // Assembled at run time so the fixture never exists as a token-shaped
  // literal in the source a secret scanner reads.
  const token = `ghp_${"a".repeat(36)}`;
  const live = normaliseGateOutputLines(
    `fatal: could not read https://${token}@example.com`,
  );
  assertEquals(live.length, 1);
  assertEquals(
    live[0]?.includes(token),
    false,
    "a token must be masked before the comparison sees it",
  );
});

// ---------------------------------------------------------------------------
// decidePreExistingGateFailure — the acceptance cases from Issue #1852
// ---------------------------------------------------------------------------

Deno.test("decidePreExistingGateFailure - baseline X, post-change X is pre-existing", () => {
  const decision = decidePreExistingGateFailure(
    { passed: false, failedChecks: [check("repo check", RED)] },
    [check("repo check", RED)],
  );
  assertEquals(decision.preExisting, true);
  assertEquals(decision.reason, "pre_existing");
  assertEquals(decision.checks, ["repo check"]);
  assertEquals(decision.newLines, []);
});

Deno.test("decidePreExistingGateFailure - baseline X, post-change X plus a new line is a failure", () => {
  const decision = decidePreExistingGateFailure(
    { passed: false, failedChecks: [check("repo check", RED)] },
    [check("repo check", `${RED}\n  docs/new.md:1 version-comment-drift`)],
  );
  assertEquals(decision.preExisting, false);
  assertEquals(decision.reason, "new_output");
  assertEquals(decision.newLines, [
    "repo check: docs/new.md:1 version-comment-drift",
  ]);
});

Deno.test("decidePreExistingGateFailure - a check that was green at baseline is a failure", () => {
  const decision = decidePreExistingGateFailure(
    { passed: false, failedChecks: [check("repo check", RED)] },
    [check("repo check", RED), check("deno tests", "1 test failed")],
  );
  assertEquals(decision.preExisting, false);
  assertEquals(decision.reason, "new_failing_check");
});

Deno.test("decidePreExistingGateFailure - a subset of the baseline's red checks is pre-existing", () => {
  const decision = decidePreExistingGateFailure(
    {
      passed: false,
      failedChecks: [check("repo check", RED), check("mermaid", "bad block")],
    },
    [check("repo check", RED)],
  );
  assertEquals(decision.preExisting, true);
  assertEquals(decision.checks, ["repo check"]);
});

Deno.test("decidePreExistingGateFailure - only timings differ, so the failure is pre-existing", () => {
  const decision = decidePreExistingGateFailure(
    {
      passed: false,
      failedChecks: [check("repo check", `${RED}\n  ⏱  repo check: 3.1s`)],
    },
    [check("repo check", `${RED}\n  ⏱  repo check: 7.9s`)],
  );
  assertEquals(decision.preExisting, true);
});

/** Decide on one check that printed `before` at baseline and `now` since. */
function decideOn(before: string, now: string) {
  return decidePreExistingGateFailure(
    { passed: false, failedChecks: [check("unit", before)] },
    [check("unit", now)],
  );
}

Deno.test("decidePreExistingGateFailure - a duration that is the value under test is not masked (Issue #6058)", () => {
  const base = 'FAIL duration.test.js\nExpected: "1s"\nReceived: "2s"';
  const changed = decideOn(base, base.replace('"2s"', '"3s"'));
  assertEquals(changed.preExisting, false);
  assertEquals(changed.reason, "new_output");
  assertEquals(changed.newLines, ['unit: Received: "3s"']);
  assertEquals(decideOn(base, base).preExisting, true);

  for (
    const [before, now] of [
      ["AssertionError: finished in 2s", "AssertionError: finished in 3s"],
      ["E assert 2s == 1s", "E assert 3s == 1s"],
      ["-   (2s)", "-   (3s)"],
      ["left: 2ms", "left: 3ms"],
      [
        "FAILED retry_test after a 5s delay x",
        "FAILED retry_test after a 6s delay x",
      ],
      ["deadline is (5s)", "deadline is (6s)"],
      ["waits 01:15 min", "waits 02:15 min"],
    ] as const
  ) {
    assertEquals(decideOn(before, now).preExisting, false, before);
  }
});

Deno.test("decidePreExistingGateFailure - the elapsed times tools print still compare as pre-existing (Issue #6058)", () => {
  for (
    const [before, now] of [
      ["waits 5s ... FAILED (12ms)", "waits 5s ... FAILED (9ms)"],
      ["✕ should expire (5 ms)", "✕ should expire (17 ms)"],
      ["Time:        1.234 s, estimated 2 s", "Time: 2.5 s, estimated 3 s"],
      [
        "Duration  1.2s (setup 30ms, tests 1s)",
        "Duration  2s (setup 9ms, tests 2s)",
      ],
      ["--- FAIL: TestExpiry (0.01s)", "--- FAIL: TestExpiry (0.42s)"],
      ["FAIL\texample.com/pkg\t0.005s", "FAIL\texample.com/pkg\t1.205s"],
      [
        "test result: FAILED. 3 passed; 1 failed; finished in 0.02s",
        "test result: FAILED. 3 passed; 1 failed; finished in 1.52s",
      ],
      [
        "Tests run: 2, Failures: 1, Time elapsed: 0.05 s <<< FAILURE!",
        "Tests run: 2, Failures: 1, Time elapsed: 1.5 s <<< FAILURE!",
      ],
      ["[INFO] Total time:  01:15 min", "[INFO] Total time:  42.1 s"],
      [
        "=== 1 failed, 2 passed in 72.12s (0:01:12) ===",
        "== 1 failed, 2 passed in 172.12s (0:02:52) ==",
      ],
    ] as const
  ) {
    assertEquals(decideOn(before, now).newLines, [], before);
  }
});

Deno.test("decidePreExistingGateFailure - a long hostile line is compared in linear time (Issue #6058)", () => {
  for (
    const line of [
      "FAILED " + "1s (".repeat(20000) + "x",
      "FAILED " + "1m ".repeat(20000) + "x",
      "FAILED " + "9".repeat(50000) + "!",
      "Time: " + "1s ".repeat(20000),
      "FAILED in 1s " + "=".repeat(50000) + "x",
    ]
  ) {
    assertEquals(decideOn(line, line).preExisting, true);
  }
});

// ---------------------------------------------------------------------------
// decidePreExistingGateFailure — fail-closed cases
// ---------------------------------------------------------------------------

Deno.test("decidePreExistingGateFailure - no baseline decides against the bypass", () => {
  assertEquals(
    decidePreExistingGateFailure(undefined, [check("repo check", RED)]),
    { preExisting: false, reason: "baseline_passed", checks: [], newLines: [] },
  );
});

Deno.test("decidePreExistingGateFailure - a passing baseline decides against the bypass", () => {
  const decision = decidePreExistingGateFailure(
    { passed: true, failedChecks: [] },
    [check("repo check", RED)],
  );
  assertEquals(decision.preExisting, false);
  assertEquals(decision.reason, "baseline_passed");
});

Deno.test("decidePreExistingGateFailure - a baseline with no recorded checks decides against the bypass", () => {
  const decision = decidePreExistingGateFailure(
    { passed: false },
    [check("repo check", RED)],
  );
  assertEquals(decision.preExisting, false);
  assertEquals(decision.reason, "baseline_unattributed");
});

Deno.test("decidePreExistingGateFailure - no current failing check decides against the bypass", () => {
  const decision = decidePreExistingGateFailure(
    { passed: false, failedChecks: [check("repo check", RED)] },
    [],
  );
  assertEquals(decision.preExisting, false);
  assertEquals(decision.reason, "no_failing_checks");
});

// ---------------------------------------------------------------------------
// Maven finish timestamps and pytest summary padding (Issue #5003)
// ---------------------------------------------------------------------------

/** Centre a message in `=` padding to 80 columns, as pytest's write_sep does. */
function pytestSep(msg: string): string {
  const n = Math.floor((80 - msg.length - 2) / 2);
  let line = `${"=".repeat(n)} ${msg} ${"=".repeat(n)}`;
  if (line.length < 80) line += "=";
  return line;
}

function mavenFooter(
  total: string,
  finished: string,
  prefix = "[INFO] ",
): string {
  return [
    "[INFO] ------------------------------------------------------------------------",
    "[INFO] BUILD FAILURE",
    "[INFO] ------------------------------------------------------------------------",
    `[INFO] Total time:  ${total}`,
    `${prefix}Finished at: ${finished}`,
    "[INFO] ------------------------------------------------------------------------",
    "[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.2.5:test (default-test) on project demo: There are test failures.",
  ].join("\n");
}

function decide(baselineOutput: string, currentOutput: string) {
  return decidePreExistingGateFailure(
    { passed: false, failedChecks: [check("tests", baselineOutput)] },
    [check("tests", currentOutput)],
  );
}

Deno.test("decidePreExistingGateFailure - Maven failure footers differing only in elapsed and finish times are pre-existing", () => {
  const pairs: [string, string][] = [
    [
      mavenFooter("12.345 s", "2026-11-13T10:30:45+11:00"),
      mavenFooter("01:15 min", "2026-11-14T02:03:04Z"),
    ],
    [
      mavenFooter("12.345 s", "2026-11-13T10:30:45+11:00", ""),
      mavenFooter("01:15 min", "2026-11-14T02:03:04Z", ""),
    ],
  ];
  for (const [baseline, current] of pairs) {
    const decision = decide(baseline, current);
    assertEquals(decision.preExisting, true);
    assertEquals(decision.reason, "pre_existing");
    assertEquals(decision.newLines, []);
  }
});

Deno.test("decidePreExistingGateFailure - pytest summaries crossing duration-width and clock boundaries are pre-existing", () => {
  const pairs: [string, string][] = [
    ["1 failed, 2 passed in 9.87s", "1 failed, 2 passed in 10.02s"],
    [
      "1 failed, 2 passed in 99.98s (0:01:39)",
      "1 failed, 2 passed in 100.02s (0:01:40)",
    ],
    ["1 failed, 2 passed in 59.87s", "1 failed, 2 passed in 60.02s (0:01:00)"],
    ["1 failed, 1 warning in 0.12s", "1 failed, 1 warning in 12.34s"],
    ["no tests ran in 0.01s", "no tests ran in 10.02s"],
    [
      "1 failed, 1 skipped, 2 xfailed, 3 errors in 9.99s",
      "1 failed, 1 skipped, 2 xfailed, 3 errors in 10.01s",
    ],
  ];
  for (const [a, b] of pairs) {
    const baseline = pytestSep(a);
    const current = pytestSep(b);
    assertEquals(
      baseline.match(/=/g)!.length !== current.match(/=/g)!.length,
      true,
      `raw inputs must differ in padding: ${baseline} / ${current}`,
    );
    const decision = decide(baseline, current);
    assertEquals(decision.preExisting, true, `${baseline} vs ${current}`);
    assertEquals(decision.reason, "pre_existing");
    assertEquals(decision.newLines, []);
  }
});

Deno.test("decidePreExistingGateFailure - Maven and pytest footer normalisation keeps real differences as new output", () => {
  const summaryA = pytestSep("1 failed, 2 passed in 9.87s");
  const summaryB = pytestSep("2 failed, 1 passed in 10.02s");
  const cases: [string, string, string][] = [
    [summaryA, summaryB, "2 failed, 1 passed"],
    [
      summaryA,
      `FAILED tests/test_x.py::test_b - assert 1 == 2\n${summaryA}`,
      "FAILED tests/test_x.py::test_b",
    ],
    [
      "2026-11-13T10:30:45Z connection refused",
      "2026-11-14T02:03:04Z connection refused",
      "2026-11-14T02:03:04Z connection refused",
    ],
    [
      "[INFO] Finished at: 2026-11-13T10:30:45Z with errors",
      "[INFO] Finished at: 2026-11-14T02:03:04Z with errors",
      "2026-11-14T02:03:04Z with errors",
    ],
    [
      "[ERROR] Finished at: 2026-11-13T10:30:45Z",
      "[ERROR] Finished at: 2026-11-14T02:03:04Z",
      "[ERROR] Finished at: 2026-11-14T02:03:04Z",
    ],
    ["E assert 1 == 2", "E assert 1 === 2", "E assert 1 === 2"],
    ["== ERRORS ==", "=== ERRORS ===", "=== ERRORS ==="],
    [
      "===== short test summary info =====",
      "====== short test summary info ======",
      "====== short test summary info ======",
    ],
    [
      "== 1 exploded in 1.00s ==",
      "=== 1 exploded in 10.00s ===",
      "=== 1 exploded in <duration> ===",
    ],
  ];
  for (const [baseline, current, named] of cases) {
    const decision = decide(baseline, current);
    assertEquals(decision.preExisting, false, `${baseline} vs ${current}`);
    assertEquals(decision.reason, "new_output");
    assertEquals(
      decision.newLines.length > 0 &&
        decision.newLines.some((l) => l.includes(named)),
      true,
      `newLines ${JSON.stringify(decision.newLines)} should name ${named}`,
    );
  }
  assertEquals(
    normaliseGateOutputLines(pytestSep("1 failed, 2 passed in 9.87s")),
    ["= 1 failed, 2 passed in <duration> ="],
  );
  assertEquals(
    normaliseGateOutputLines("[INFO] Finished at: 2026-11-13T10:30:45+11:00"),
    ["[INFO] Finished at: <timestamp>"],
  );
});

Deno.test("normaliseGateOutputLines - Maven and pytest footer patterns handle long rejected inputs", () => {
  assertEquals(
    normaliseGateOutputLines("=".repeat(50000) + " 1 failed in 1.00s x"),
    ["=".repeat(50000) + " 1 failed in <duration> x"],
  );
  assertEquals(
    normaliseGateOutputLines("= 1 failed in 1.00s " + "=".repeat(50000) + "x"),
    ["= 1 failed in <duration> " + "=".repeat(50000) + "x"],
  );
  assertEquals(
    normaliseGateOutputLines("= " + "1 failed, ".repeat(20000) + "x"),
    ["= " + "1 failed, ".repeat(20000) + "x"],
  );
  assertEquals(
    normaliseGateOutputLines(
      "[INFO] Finished at: 2026-11-13T10:30:45" + "9".repeat(50000),
    ),
    ["[INFO] Finished at: 2026-11-13T10:30:45" + "9".repeat(50000)],
  );
  assertEquals(
    normaliseGateOutputLines("Finished at: " + " ".repeat(50000) + "x"),
    ["Finished at: x"],
  );
});
