/**
 * Repair-delta classification and stale-approval dismissal (Issue #5843).
 * Drives the public entry points: a real temp git repo for the delta read and
 * a stateful fake gh for the dismissal. Outcomes are judged by the reason text
 * and by the final state of each review the fake holds.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  assessRepairDelta,
  classifyRepairDelta,
  dismissStaleApprovalsAfterRepair,
  dismissStaleApprovalsWithRetry,
  type FormatSource,
  type RepairDeltaAssessment,
  type RepairKind,
} from "../lib/repair_delta_review.ts";
import { REVIEW_MARKER } from "../lib/fleet_review_hold.ts";
import { runGitCommand } from "../lib/git_timeout.ts";

const SUMMARY = "docs/archive/pr-summaries/pr-summary-12.md";

Deno.test("classify: a summary-only or empty delta is low-risk", () => {
  assertEquals(classifyRepairDelta("ci", [SUMMARY]), {
    risk: "low",
    reason: "only the PR summary file changed",
  });
  assertEquals(classifyRepairDelta("ci", []), {
    risk: "low",
    reason: "no change",
  });
});

Deno.test("classify: look-alike summary paths are behavioural", () => {
  for (const path of [`${SUMMARY}.bak`, "src/pr-summary-1.md"]) {
    const result = classifyRepairDelta("ci", [path]);
    assertEquals(result.risk, "behavioural");
    assert(result.reason.includes(path), result.reason);
  }
});

Deno.test("classify: a mixed delta names only the non-summary path", () => {
  const result = classifyRepairDelta("ci", [SUMMARY, "src/port.ts"]);
  assertEquals(result.risk, "behavioural");
  assert(result.reason.includes("src/port.ts"), result.reason);
  assert(!result.reason.includes(SUMMARY), result.reason);
});

Deno.test("classify: reason caps the named paths and counts the rest", () => {
  const paths = Array.from({ length: 13 }, (_, i) => `src/f${i}.ts`);
  const result = classifyRepairDelta("ci", paths);
  assertEquals(result.risk, "behavioural");
  assert(result.reason.includes("and 3 more"), result.reason);
  assert(!result.reason.includes("src/f10.ts"), result.reason);
});

Deno.test("classify: a conflict repair is behavioural whatever the files", () => {
  for (const paths of [[], [SUMMARY], ["src/a.ts"]]) {
    const result = classifyRepairDelta("conflict", paths);
    assertEquals(result.risk, "behavioural");
    assert(result.reason.includes("conflict"), result.reason);
  }
});

Deno.test("classify: a review-fix repair is path-based like a CI repair", () => {
  assertEquals(classifyRepairDelta("review", [SUMMARY]).risk, "low");
  assertEquals(classifyRepairDelta("review", ["src/a.ts"]).risk, "behavioural");
  assertEquals(
    classifyRepairDelta("review", ["src/a.ts"]),
    classifyRepairDelta("ci", ["src/a.ts"]),
  );
  assertEquals(
    classifyRepairDelta("review", []),
    classifyRepairDelta("ci", []),
  );
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await runGitCommand(args, { cwd });
  if (!r.ok || r.value.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed`);
  }
  return r.value.stdout.trim();
}

async function withRepo(
  body: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "repair-delta-5843-" });
  try {
    await git(dir, "init", "-q", "-b", "main");
    await git(dir, "config", "user.email", "t@example.com");
    await git(dir, "config", "user.name", "T");
    await git(dir, "config", "commit.gpgsign", "false");
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function commitAll(dir: string, message: string): Promise<string> {
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", message);
  return await git(dir, "rev-parse", "HEAD");
}

Deno.test("assess: a pure re-indent of a TypeScript file is formatting-only, so low-risk", async () => {
  await withRepo(async (dir) => {
    const src = "export function f(): number {\n  return 1;\n}\n";
    await Deno.writeTextFile(`${dir}/a.ts`, src.replaceAll("  ", "    "));
    const base = await commitAll(dir, "base");
    await Deno.writeTextFile(`${dir}/a.ts`, src);
    const indent = await commitAll(dir, "indent");

    const result = await assessRepairDelta(
      "ci",
      dir,
      base,
      indent,
      runGitCommand,
    );
    assertEquals(result.risk, "low");
    assert(result.reason.includes("only formatting changed"), result.reason);
    assert(result.reason.includes("a.ts"), result.reason);
  });
});

/** Commit `before`, then `after`, at `path`, and assess the second commit. */
async function assessEdit(
  files: { path: string; before: string; after: string }[],
  options: { kind?: RepairKind; format?: FormatSource } = {},
): Promise<{ risk: string; reason: string }> {
  let out: { risk: string; reason: string } | undefined;
  await withRepo(async (dir) => {
    for (const f of files) {
      await Deno.mkdir(`${dir}/${f.path}`.replace(/\/[^/]*$/, ""), {
        recursive: true,
      });
      await Deno.writeTextFile(`${dir}/${f.path}`, f.before);
    }
    const base = await commitAll(dir, "base");
    for (const f of files) {
      if (f.after === "") await Deno.remove(`${dir}/${f.path}`);
      else await Deno.writeTextFile(`${dir}/${f.path}`, f.after);
    }
    const head = await commitAll(dir, "edit");
    out = await assessRepairDelta(
      options.kind ?? "ci",
      dir,
      base,
      head,
      runGitCommand,
      ...(options.format ? [options.format] : []),
    );
  });
  return out!;
}

const SRC = "export function f(x: number): number {\n  return x + 1;\n}\n";

// Evasion table (CODING-STANDARDS.md, Writing a gate over text): each nearby
// variant of a formatting-only edit that changes behaviour stays behavioural.
const EVASIONS: {
  name: string;
  files: { path: string; before: string; after: string }[];
}[] = [
  {
    name: "a reformat that also changes an operator",
    files: [{
      path: "a.ts",
      before: SRC,
      after: SRC.replaceAll("  ", "    ").replace("x + 1", "x - 1"),
    }],
  },
  {
    name: "a reformat that comments out a statement",
    files: [{
      path: "a.ts",
      before: SRC,
      after: SRC.replace("  return x + 1;", "    // return x + 1;"),
    }],
  },
  {
    name: "a template literal's whitespace",
    files: [{
      path: "a.ts",
      before: "export const t = `a b`;\n",
      after: "export const t = `a  b`;\n",
    }],
  },
  {
    name: "a reformat that drops a statement-separating semicolon",
    files: [{
      path: "a.js",
      before: "let a = b;\n(c || d).e();\n",
      after: "let a = b\n(c || d).e()\n",
    }],
  },
  {
    name: "a reformat of one file beside a behavioural edit of another",
    files: [
      { path: "a.ts", before: SRC, after: SRC.replaceAll("  ", "    ") },
      { path: "b.ts", before: SRC, after: SRC.replace("+ 1", "+ 2") },
    ],
  },
  {
    name: "a YAML re-indent (not formatted, so never proven)",
    files: [{
      path: "ci.yml",
      before: "a:\n  b: 1\n",
      after: "a:\n    b: 1\n",
    }],
  },
  {
    name: "a file that no longer parses",
    files: [{ path: "a.ts", before: SRC, after: SRC + "}\n" }],
  },
  {
    name: "a deleted file",
    files: [{ path: "a.ts", before: SRC, after: "" }],
  },
  {
    name: 'a dropped "use strict" directive the formatter would restore',
    files: [{
      path: "a.cjs",
      before: '"use strict";\nObject.freeze(o).x = 1;\n',
      after: '("use strict");\nObject.freeze(o).x = 1;\n',
    }],
  },
  {
    name: "a call joined under a @ts-ignore comment",
    files: [{
      path: "a.ts",
      before: '// @ts-ignore\nf(\n  1,\n  g("x"),\n);\n',
      after: '// @ts-ignore\nf(1, g("x"));\n',
    }],
  },
  {
    name: "a reformat whose result is not the formatter's own output",
    files: [{
      path: "a.ts",
      before: SRC,
      after: SRC.replaceAll("  ", "    "),
    }],
  },
  {
    name: "a JSON value change hidden in a reformat",
    files: [{
      path: "deno.json",
      before: '{"test": {"include": ["src/"]}}\n',
      after: '{\n  "test": { "include": ["src/"], "exclude": ["x"] }\n}\n',
    }],
  },
];

for (const evasion of EVASIONS) {
  Deno.test(`assess: ${evasion.name} is behavioural`, async () => {
    const result = await assessEdit(evasion.files);
    assertEquals(result.risk, "behavioural", result.reason);
  });
}

Deno.test("assess: a JSON reformat is formatting-only, so low-risk", async () => {
  const result = await assessEdit([{
    path: "deno.json",
    before: '{"test" : {"include":["src/"]}}\n',
    after: '{ "test": { "include": ["src/"] } }\n',
  }]);
  assertEquals(result.risk, "low", result.reason);
});

Deno.test("assess: a quote-style change is formatting-only, so low-risk", async () => {
  const result = await assessEdit([{
    path: "a.ts",
    before: "export const s = 'a b'\n",
    after: 'export const s = "a b";\n',
  }]);
  assertEquals(result.risk, "low", result.reason);
});

Deno.test("assess: an unavailable formatter fails closed to behavioural", async () => {
  let calls = 0;
  const result = await assessEdit(
    [{ path: "a.ts", before: SRC.replaceAll("  ", "    "), after: SRC }],
    {
      format: () => {
        calls++;
        return Promise.resolve(undefined);
      },
    },
  );
  assertEquals(result.risk, "behavioural");
  assert(result.reason.includes("a.ts"), result.reason);
  assertEquals(calls, 1);
});

/** A formatter stub that proves every edit and counts how often it ran. */
function provingFormatter(
  after: string,
): { format: FormatSource; calls(): number } {
  let calls = 0;
  return {
    format: () => {
      calls++;
      return Promise.resolve(after);
    },
    calls: () => calls,
  };
}

function reindentEdits(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    path: `src/f${i}.ts`,
    before: SRC.replaceAll("  ", "    "),
    after: SRC,
  }));
}

Deno.test("assess: 20 formatting-only files, the cap, stay low-risk", async () => {
  const stub = provingFormatter(SRC);
  const result = await assessEdit(reindentEdits(20), { format: stub.format });
  assertEquals(result.risk, "low", result.reason);
  assertEquals(stub.calls(), 20);
});

Deno.test("assess: 21 formatting-only files, over the cap, fail closed without formatting", async () => {
  // Negative control: the stub would prove every file, so only the file cap
  // makes this behavioural.
  const stub = provingFormatter(SRC);
  const result = await assessEdit(reindentEdits(21), { format: stub.format });
  assertEquals(result.risk, "behavioural");
  assert(result.reason.includes("and 11 more"), result.reason);
  assertEquals(stub.calls(), 0);
});

Deno.test("assess: a blob over the size limit fails closed without formatting", async () => {
  const comment = `// ${"x".repeat(512 * 1024)}\n`;
  for (const side of ["before", "after"] as const) {
    const before = comment + SRC.replaceAll("  ", "    ");
    const after = comment + SRC;
    const edit = side === "before"
      ? { path: "big.ts", before, after: SRC }
      : { path: "big.ts", before: SRC.replaceAll("  ", "    "), after };
    const stub = provingFormatter(edit.after);
    const result = await assessEdit([edit], { format: stub.format });
    assertEquals(result.risk, "behavioural", `${side}: ${result.reason}`);
    assert(result.reason.includes("big.ts"), result.reason);
    assertEquals(stub.calls(), 0, side);
  }
});

Deno.test("assess: a blob just under the size limit is still formatted", async () => {
  const before = `// ${"x".repeat(512 * 1024 - 64)}\n` +
    SRC.replaceAll("  ", "    ");
  const after = before.replaceAll("    ", "  ");
  const stub = provingFormatter(after);
  const result = await assessEdit([{ path: "big.ts", before, after }], {
    format: stub.format,
  });
  assertEquals(result.risk, "low", result.reason);
  assertEquals(stub.calls(), 1);
});

for (
  const failure of [
    {
      name: "a non-zero cat-file exit",
      run: (cwd: string) =>
        runGitCommand(["cat-file", "blob", "0".repeat(40)], { cwd }),
    },
    {
      name: "a cat-file spawn error",
      run: () =>
        Promise.resolve({
          ok: false as const,
          error: new Error("spawn failed"),
        }),
    },
  ]
) {
  Deno.test(`assess: ${failure.name} fails closed without formatting`, async () => {
    await withRepo(async (dir) => {
      await Deno.writeTextFile(`${dir}/a.ts`, SRC.replaceAll("  ", "    "));
      const base = await commitAll(dir, "base");
      await Deno.writeTextFile(`${dir}/a.ts`, SRC);
      const head = await commitAll(dir, "indent");
      const catFiles: string[][] = [];
      const runGit: typeof runGitCommand = (args, options) => {
        if (args[0] !== "cat-file") return runGitCommand(args, options);
        catFiles.push(args);
        return failure.run(options?.cwd ?? dir);
      };
      const stub = provingFormatter(SRC);
      const result = await assessRepairDelta(
        "ci",
        dir,
        base,
        head,
        runGit,
        stub.format,
      );
      assertEquals(result.risk, "behavioural", result.reason);
      assert(result.reason.includes("a.ts"), result.reason);
      assertEquals(catFiles.length, 1);
      assertEquals(stub.calls(), 0);
    });
  });
}

Deno.test("assess: a mode-only change is behavioural", async () => {
  await withRepo(async (dir) => {
    await Deno.writeTextFile(`${dir}/run.ts`, SRC);
    const base = await commitAll(dir, "base");
    await Deno.chmod(`${dir}/run.ts`, 0o755);
    const head = await commitAll(dir, "chmod");
    const result = await assessRepairDelta(
      "ci",
      dir,
      base,
      head,
      runGitCommand,
    );
    assertEquals(result.risk, "behavioural", result.reason);
  });
});

Deno.test("assess: a whitespace change inside a string literal is behavioural", async () => {
  await withRepo(async (dir) => {
    await Deno.writeTextFile(
      `${dir}/greet.ts`,
      'export const greeting = "a b";\n',
    );
    const base = await commitAll(dir, "base");
    await Deno.writeTextFile(
      `${dir}/greet.ts`,
      'export const greeting = "ab";\n',
    );
    const edited = await commitAll(dir, "edited");

    const result = await assessRepairDelta(
      "ci",
      dir,
      base,
      edited,
      runGitCommand,
    );
    assertEquals(result.risk, "behavioural");
    assert(result.reason.includes("greet.ts"), result.reason);
  });
});

Deno.test("assess: a Python re-indent is behavioural", async () => {
  await withRepo(async (dir) => {
    await Deno.writeTextFile(
      `${dir}/f.py`,
      "def f(x):\n    if x:\n        return 1\n    return 0\n",
    );
    const base = await commitAll(dir, "base");
    await Deno.writeTextFile(
      `${dir}/f.py`,
      "def f(x):\n  if x:\n    return 1\n  return 0\n",
    );
    const reindent = await commitAll(dir, "reindent");

    const result = await assessRepairDelta(
      "ci",
      dir,
      base,
      reindent,
      runGitCommand,
    );
    assertEquals(result.risk, "behavioural");
    assert(result.reason.includes("f.py"), result.reason);
  });
});

Deno.test("assess: a summary-only change is low-risk", async () => {
  await withRepo(async (dir) => {
    await Deno.mkdir(`${dir}/docs/archive/pr-summaries`, { recursive: true });
    await Deno.writeTextFile(`${dir}/${SUMMARY}`, "# Summary\n\nOriginal.\n");
    const base = await commitAll(dir, "base");
    await Deno.writeTextFile(`${dir}/${SUMMARY}`, "# Summary\n\nReworded.\n");
    const summary = await commitAll(dir, "summary");

    const result = await assessRepairDelta(
      "ci",
      dir,
      base,
      summary,
      runGitCommand,
    );
    assertEquals(result, {
      risk: "low",
      reason: "only the PR summary file changed",
    });
  });
});

Deno.test("assess: no change is low-risk", async () => {
  await withRepo(async (dir) => {
    await Deno.writeTextFile(`${dir}/a.ts`, "x\n");
    const base = await commitAll(dir, "base");

    const result = await assessRepairDelta(
      "ci",
      dir,
      base,
      base,
      runGitCommand,
    );
    assertEquals(result, { risk: "low", reason: "no change" });
  });
});

Deno.test("assess: an unknown ref fails closed with git's cause, never throws", async () => {
  await withRepo(async (dir) => {
    await Deno.writeTextFile(`${dir}/a.ts`, "x\n");
    const base = await commitAll(dir, "base");
    const result = await assessRepairDelta(
      "ci",
      dir,
      "deadbeef".repeat(5),
      base,
      runGitCommand,
    );
    assertEquals(result.risk, "behavioural");
    assert(
      result.reason.startsWith("the repair delta could not be read: "),
      result.reason,
    );
    assert(result.reason.includes("bad object"), result.reason);
    const dashed = await assessRepairDelta(
      "ci",
      dir,
      "--output=x",
      base,
      runGitCommand,
    );
    assertEquals(dashed.risk, "behavioural");
    assert(dashed.reason.includes("refusing the revision"), dashed.reason);
  });
});

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const MARKER = `_${REVIEW_MARKER}._`;

interface FakeReview {
  id: number;
  state: string;
  commit_id?: string | null;
  body: string | null;
}

/**
 * A stateful fake gh for PR 7. The reviews array is the server state: a
 * successful PUT to .../reviews/<id>/dismissals carrying -f event=DISMISS and a
 * message= arg flips that review to DISMISSED in place. With failDismissal
 * every PUT is rejected and nothing changes.
 */
function fakeGh(reviews: FakeReview[], failDismissal = false) {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    if (args.includes("-X")) {
      if (failDismissal) return Promise.reject(new Error("HTTP 422"));
      const path = args[args.indexOf("-X") + 2] ?? "";
      const id = /^repos\/o\/r\/pulls\/7\/reviews\/(\d+)\/dismissals$/
        .exec(path)?.[1];
      const review = reviews.find((r) => String(r.id) === id);
      const hasEvent = args.includes("event=DISMISS");
      const hasMessage = args.some((a) => a.startsWith("message="));
      if (!review || !hasEvent || !hasMessage) {
        return Promise.reject(
          new Error(`unexpected dismissal ${args.join(" ")}`),
        );
      }
      review.state = "DISMISSED";
      return Promise.resolve("{}");
    }
    if (args[1] === "repos/o/r/pulls/7") return Promise.resolve(`${HEAD}\n`);
    if (args[1] === "repos/o/r/pulls/7/reviews") {
      return Promise.resolve(JSON.stringify([reviews]));
    }
    return Promise.reject(new Error(`unexpected gh ${args.join(" ")}`));
  };
  return { gh, calls };
}

/** The final state of each review as "id:state", in order. */
function states(reviews: FakeReview[]): string[] {
  return reviews.map((r) => `${r.id}:${r.state}`);
}

const behavioural: RepairDeltaAssessment = {
  risk: "behavioural",
  reason: "the repair changed src/a.ts",
};

function run(gh: (a: string[]) => Promise<string>, assessment = behavioural) {
  return dismissStaleApprovalsAfterRepair({
    repo: "o/r",
    prNumber: 7,
    kind: "ci",
    assessment,
    pushedHead: HEAD,
    gh,
    sleep: () => Promise.resolve(),
  });
}

Deno.test("dismiss: a low-risk assessment makes no gh call", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: OLD, body: MARKER },
  ];
  const { gh, calls } = fakeGh(reviews);
  await run(gh, classifyRepairDelta("ci", []));
  assertEquals(calls.length, 0);
  assertEquals(states(reviews), ["1:APPROVED"]);
});

Deno.test("dismiss: only a stale fleet approval is dismissed", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: OLD, body: MARKER },
    { id: 2, state: "APPROVED", commit_id: HEAD, body: MARKER },
    { id: 3, state: "APPROVED", commit_id: OLD, body: "LGTM from a human" },
    { id: 4, state: "CHANGES_REQUESTED", commit_id: OLD, body: MARKER },
  ];
  const { gh, calls } = fakeGh(reviews);
  await run(gh);
  assertEquals(states(reviews), [
    "1:DISMISSED",
    "2:APPROVED",
    "3:APPROVED",
    "4:CHANGES_REQUESTED",
  ]);
  const puts = calls.filter((c) => c.includes("-X"));
  assertEquals(puts.length, 1);
  assert(puts[0]!.includes("repos/o/r/pulls/7/reviews/1/dismissals"));
  const message = puts[0]!.find((a) => a.startsWith("message="))!;
  assert(message.includes("Issue #5843"));
  assert(message.length < 1000);
});

Deno.test("dismiss: a review missing commit_id throws naming the field", async () => {
  const reviews: FakeReview[] = [{ id: 1, state: "APPROVED", body: MARKER }];
  const { gh } = fakeGh(reviews);
  await assertRejects(() => run(gh), Error, "commit_id");
  assertEquals(states(reviews), ["1:APPROVED"]);
});

Deno.test("dismiss: a null commit_id is stale and dismissed as an earlier commit", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: null, body: MARKER },
  ];
  const { gh, calls } = fakeGh(reviews);
  await run(gh);
  assertEquals(states(reviews), ["1:DISMISSED"]);
  const put = calls.find((c) => c.includes("-X"))!;
  const message = put.find((a) => a.startsWith("message="))!;
  assert(message.includes("an earlier commit"), message);
});

Deno.test("dismiss: a null body on a non-marker review is ignored", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "COMMENTED", commit_id: OLD, body: null },
  ];
  const { gh, calls } = fakeGh(reviews);
  await run(gh);
  assertEquals(states(reviews), ["1:COMMENTED"]);
  assertEquals(calls.filter((c) => c.includes("-X")).length, 0);
});

Deno.test("dismiss: a gh failure on the dismissal propagates and leaves the approval", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: OLD, body: MARKER },
  ];
  const { gh } = fakeGh(reviews, true);
  await assertRejects(() => run(gh), Error, "HTTP 422");
  assertEquals(states(reviews), ["1:APPROVED"]);
});

Deno.test("dismiss: refuses an invalid repo or PR number", async () => {
  const { gh } = fakeGh([]);
  await assertRejects(
    () =>
      dismissStaleApprovalsAfterRepair({
        repo: "o/r; rm",
        prNumber: 7,
        kind: "ci",
        assessment: behavioural,
        pushedHead: HEAD,
        gh,
      }),
    Error,
    "Invalid repository",
  );
  await assertRejects(
    () =>
      dismissStaleApprovalsAfterRepair({
        repo: "o/r",
        prNumber: 0,
        kind: "ci",
        assessment: behavioural,
        pushedHead: HEAD,
        gh,
      }),
    Error,
    "Invalid PR number",
  );
});

Deno.test("dismiss: a head that is not a commit id throws", async () => {
  const gh = (_args: string[]): Promise<string> => Promise.resolve("oops\n");
  await assertRejects(() => run(gh), Error, "is not a commit id");
});

Deno.test("dismiss: a human approval quoting the marker in prose is not dismissed", async () => {
  const reviews: FakeReview[] = [
    {
      id: 1,
      state: "APPROVED",
      commit_id: OLD,
      body: `Fine. Reviewed like _${REVIEW_MARKER}._ does, by hand.`,
    },
  ];
  const { gh, calls } = fakeGh(reviews);
  await run(gh);
  assertEquals(states(reviews), ["1:APPROVED"]);
  assertEquals(calls.filter((c) => c.includes("-X")).length, 0);
});

Deno.test("dismiss: a review-kind dismissal is dismissed and says review-fix", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: OLD, body: MARKER },
  ];
  const { gh, calls } = fakeGh(reviews);
  await dismissStaleApprovalsAfterRepair({
    repo: "o/r",
    prNumber: 7,
    kind: "review",
    assessment: behavioural,
    pushedHead: HEAD,
    gh,
  });
  assertEquals(states(reviews), ["1:DISMISSED"]);
  const put = calls.find((c) => c.includes("-X"))!;
  const message = put.find((a) => a.startsWith("message="))!;
  assert(message.includes("A review-fix repair changed"), message);
});

Deno.test("dismiss: a PR read lagging at the pre-push head waits for the pushed head", async () => {
  // GitHub reports the pre-push head OLD twice, then the pushed head HEAD. The
  // approval of OLD must not look current while the read lags.
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: OLD, body: MARKER },
  ];
  const { gh: inner } = fakeGh(reviews);
  let headReads = 0;
  const gh = (args: string[]): Promise<string> => {
    if (args[1] === "repos/o/r/pulls/7") {
      headReads++;
      return Promise.resolve(`${headReads <= 2 ? OLD : HEAD}\n`);
    }
    return inner(args);
  };
  await run(gh);
  assertEquals(headReads, 3);
  assertEquals(states(reviews), ["1:DISMISSED"]);
});

Deno.test("dismiss: a PR read that never reaches the pushed head throws, never a clean dismissed 0", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: OLD, body: MARKER },
  ];
  const { gh: inner, calls } = fakeGh(reviews);
  const gh = (args: string[]): Promise<string> =>
    args[1] === "repos/o/r/pulls/7" ? Promise.resolve(`${OLD}\n`) : inner(args);
  const logs: string[] = [];
  await assertRejects(
    () =>
      dismissStaleApprovalsAfterRepair({
        repo: "o/r",
        prNumber: 7,
        kind: "ci",
        assessment: behavioural,
        pushedHead: HEAD,
        gh,
        log: (message) => logs.push(message),
        sleep: () => Promise.resolve(),
      }),
    Error,
    "not the pushed head",
  );
  assertEquals(states(reviews), ["1:APPROVED"]);
  assertEquals(calls.length, 0);
  assert(!logs.some((line) => line.includes("dismissed 0")), logs.join("\n"));
});

Deno.test("dismiss: refuses a pushed head that is not a commit id", async () => {
  const { gh, calls } = fakeGh([]);
  await assertRejects(
    () =>
      dismissStaleApprovalsAfterRepair({
        repo: "o/r",
        prNumber: 7,
        kind: "ci",
        assessment: behavioural,
        pushedHead: "HEAD",
        gh,
      }),
    Error,
    "pushed head is not a commit id",
  );
  assertEquals(calls.length, 0);
});

/** Wrap a fake gh so the first `failures` dismissal PUTs reject with `message`. */
function flakyPut(
  inner: (a: string[]) => Promise<string>,
  message: string,
  failures: number,
) {
  const state = { puts: 0 };
  const gh = (args: string[]): Promise<string> => {
    if (args.includes("-X")) {
      state.puts++;
      if (state.puts <= failures) return Promise.reject(new Error(message));
    }
    return inner(args);
  };
  return { gh, state };
}

function runWithRetry(gh: (a: string[]) => Promise<string>, sleeps: number[]) {
  return dismissStaleApprovalsWithRetry({
    repo: "o/r",
    prNumber: 7,
    kind: "ci",
    assessment: behavioural,
    pushedHead: HEAD,
    gh,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
}

Deno.test("retry: a transient dismissal failure is retried with back-off and then dismisses", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: OLD, body: MARKER },
  ];
  const { gh: inner } = fakeGh(reviews);
  const { gh, state } = flakyPut(inner, "HTTP 502: Bad Gateway", 1);
  const sleeps: number[] = [];
  await runWithRetry(gh, sleeps);
  assertEquals(states(reviews), ["1:DISMISSED"]);
  assertEquals(state.puts, 2);
  // The fake reports the pushed head on the first read, so every sleep here is
  // a back-off wait.
  assertEquals(sleeps.length, 1);
});

Deno.test("retry: a dismissal that always fails transiently stops after 3 attempts and throws", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: OLD, body: MARKER },
  ];
  const { gh: inner } = fakeGh(reviews);
  const { gh, state } = flakyPut(inner, "HTTP 502: Bad Gateway", 100);
  await assertRejects(() => runWithRetry(gh, []), Error, "HTTP 502");
  assertEquals(state.puts, 3);
  assertEquals(states(reviews), ["1:APPROVED"]);
});

Deno.test("retry: a permanent dismissal failure is not retried", async () => {
  const reviews: FakeReview[] = [
    { id: 1, state: "APPROVED", commit_id: OLD, body: MARKER },
  ];
  const { gh: inner } = fakeGh(reviews);
  const { gh, state } = flakyPut(
    inner,
    "HTTP 403: Resource not accessible by integration",
    100,
  );
  const sleeps: number[] = [];
  await assertRejects(
    () => runWithRetry(gh, sleeps),
    Error,
    "HTTP 403: Resource not accessible by integration",
  );
  assertEquals(state.puts, 1);
  assertEquals(sleeps.length, 0);
  assertEquals(states(reviews), ["1:APPROVED"]);
});
