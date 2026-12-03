/**
 * The delivered-fix guard refuses a clean merge that duplicates a declaration
 * both sides added independently (Issue #5691).
 *
 * When the base branch and the branch each add the same declaration line at
 * different places, Git keeps both copies with no conflict and the merged
 * source defines the name twice. These tests build real git histories in temp
 * repos, merge with real `git merge`, and assert on what the guard and
 * `mergeOntoBase` do with the result.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildMilestoneHistory,
  git,
  head,
  realGit,
  type Step,
  withTempDir,
} from "./support/delivered_fix_fixture.ts";
import {
  NO_HOST_GIT_CONFIG,
  runShieldedGit,
} from "./support/no_host_git_config.ts";
import { mergeOntoBase } from "../lib/pr_raise_sync.ts";
import {
  checkDeliveredFixes,
  type DeliveredFixFinding,
} from "../lib/delivered_fix_guard.ts";

const BRANCH = "milestone/replay";
const RUST_PATH = "src/paths.rs";
const TS_PATH = "src/prefix.ts";
const STATIC_LINE = "static COUNTER: AtomicUsize = AtomicUsize::new(0);";
const BASE_SUBJECT = "Name temp files uniquely in the base (Issue #2)";

interface Variant {
  /** Inserted after the header line, before any other content. */
  top?: string;
  aboveFirst?: string;
  insideFirst?: string;
  aboveSecond?: string;
  insideSecond?: string;
  editFirst?: boolean;
  editSecond?: boolean;
}

function filler(label: string): string[] {
  return Array.from({ length: 12 }, (_, i) => `// ${label} ${i + 1}`);
}

/** Two functions far enough apart that edits to each never touch. */
function render(variant: Variant = {}): string {
  const out = ["// paths"];
  if (variant.top !== undefined) out.push(variant.top);
  out.push(...filler("lead"));
  if (variant.aboveFirst !== undefined) out.push(variant.aboveFirst);
  out.push("fn first() {");
  if (variant.insideFirst !== undefined) out.push(variant.insideFirst);
  out.push(variant.editFirst ? "    first_fixed();" : "    first();", "}");
  out.push(...filler("gap"));
  if (variant.aboveSecond !== undefined) out.push(variant.aboveSecond);
  out.push("fn second() {");
  if (variant.insideSecond !== undefined) out.push(variant.insideSecond);
  out.push(variant.editSecond ? "    second_fixed();" : "    second();", "}");
  out.push(...filler("tail"));
  return out.join("\n") + "\n";
}

function steps(path: string, base: Variant, branch: Variant): Step[] {
  return [
    { onMain: true, subject: BASE_SUBJECT, files: { [path]: render(base) } },
    {
      onMain: false,
      subject: "Name temp files uniquely in the branch",
      files: { [path]: render(branch) },
    },
  ];
}

function occurrences(text: string, line: string): number {
  return text.split("\n").filter((l) => l === line).length;
}

/** Builds the history, merges main into the branch cleanly, and runs the guard. */
async function mergedOutcome(
  dir: string,
  path: string,
  base: Variant,
  branch: Variant,
) {
  const sinceRef = await buildMilestoneHistory(
    dir,
    steps(path, base, branch),
    { [path]: render() },
  );
  // fixture git throws on a conflict, so reaching the next line proves it was clean
  await git(dir, ["merge", "-q", "--no-edit", "main"]);
  const merged = await Deno.readTextFile(`${dir}/${path}`);
  const outcome = await checkDeliveredFixes({
    git: realGit(dir),
    sinceRef,
    baseRef: "main",
  });
  return { outcome, merged, sinceRef };
}

const DUPLICATING_BASE: Variant = {
  aboveFirst: STATIC_LINE,
  editFirst: true,
};
const DUPLICATING_BRANCH: Variant = {
  aboveSecond: STATIC_LINE,
  editSecond: true,
};

Deno.test("a clean merge that keeps two copies of a Rust static is regressed, naming the line and the base fix", async () => {
  await withTempDir(async (dir) => {
    const { outcome, merged } = await mergedOutcome(
      dir,
      RUST_PATH,
      DUPLICATING_BASE,
      DUPLICATING_BRANCH,
    );

    assertEquals(occurrences(merged, STATIC_LINE), 2, "fixture holds it twice");
    assertEquals(outcome.status, "regressed");
    if (outcome.status !== "regressed") return;
    const finding = outcome.findings.find((f) =>
      f.kind === "duplicates-delivered-line"
    );
    assert(finding !== undefined, JSON.stringify(outcome.findings));
    assertEquals(finding.evidence, STATIC_LINE);
    assertEquals(finding.path, RUST_PATH);
    assertEquals(finding.fixPath, RUST_PATH);
    assertEquals(finding.fixCommits.length, 1);
    assertStringIncludes(finding.fixCommits[0]!, BASE_SUBJECT);
    assertEquals(outcome.findings.length, 1);
  });
});

Deno.test("the same line added at the same position by both sides merges to one copy and is clear", async () => {
  await withTempDir(async (dir) => {
    const { outcome, merged } = await mergedOutcome(
      dir,
      RUST_PATH,
      { top: STATIC_LINE, editFirst: true },
      { top: STATIC_LINE, editSecond: true },
    );

    assertEquals(occurrences(merged, STATIC_LINE), 1, "git merged to one");
    assertEquals(outcome.status, "clear");
  });
});

Deno.test("repeated indented statement boilerplate in two functions is not a duplicate", async () => {
  await withTempDir(async (dir) => {
    const line = "    let dir = tempdir();";
    const { outcome, merged } = await mergedOutcome(
      dir,
      RUST_PATH,
      { insideFirst: line, editFirst: true },
      { insideSecond: line, editSecond: true },
    );

    assertEquals(occurrences(merged, line), 2, "fixture holds it twice");
    assertEquals(outcome.status, "clear");
  });
});

Deno.test("an unindented TS declaration added on both sides is regressed", async () => {
  await withTempDir(async (dir) => {
    const line = 'const SHARED_PREFIX = "tmp-";';
    const { outcome, merged } = await mergedOutcome(
      dir,
      TS_PATH,
      { aboveFirst: line, editFirst: true },
      { aboveSecond: line, editSecond: true },
    );

    assertEquals(occurrences(merged, line), 2);
    assertEquals(outcome.status, "regressed");
    if (outcome.status !== "regressed") return;
    assertEquals(
      outcome.findings.map((f) => [f.kind, f.evidence]),
      [["duplicates-delivered-line", line]],
    );
  });
});

Deno.test("the same TS declaration indented inside two functions is not a duplicate", async () => {
  await withTempDir(async (dir) => {
    const line = '  const SHARED_PREFIX = "tmp-";';
    const { outcome, merged } = await mergedOutcome(
      dir,
      TS_PATH,
      { insideFirst: line, editFirst: true },
      { insideSecond: line, editSecond: true },
    );

    assertEquals(occurrences(merged, line), 2);
    assertEquals(outcome.status, "clear");
  });
});

Deno.test("mergeOntoBase undoes a clean merge that duplicates a delivered declaration, and names it", async () => {
  await withTempDir(async (dir) => {
    const sinceRef = await buildMilestoneHistory(
      dir,
      steps(RUST_PATH, DUPLICATING_BASE, DUPLICATING_BRANCH),
      { [RUST_PATH]: render() },
    );
    await git(dir, ["config", "user.name", "t"]);
    await git(dir, ["config", "user.email", "t@example.com"]);
    await git(dir, ["config", "core.hooksPath", "/dev/null"]);

    const result = await mergeOntoBase({
      branch: BRANCH,
      baseRef: "main",
      runGit: runShieldedGit,
      cwd: dir,
    });

    assert(!result.ok, "a merge duplicating the delivered line is not kept");
    assertStringIncludes(result.error.message, "duplicates-delivered-line");
    assertStringIncludes(result.error.message, STATIC_LINE);
    assertStringIncludes(result.error.message, "was undone");
    assertEquals(await head(dir), sinceRef);
    const ancestor = await runShieldedGit(
      ["merge-base", "--is-ancestor", "main", "HEAD"],
      { cwd: dir, env: NO_HOST_GIT_CONFIG },
    );
    assert(ancestor.ok);
    assertEquals(ancestor.value.code, 1, "main is not an ancestor of HEAD");
  });
});

/** One file per line, all in one history; returns the findings per path. */
async function findingsForDuplicatedLines(
  lines: Array<{ path: string; line: string }>,
) {
  let result: DeliveredFixFinding[] = [];
  await withTempDir(async (dir) => {
    const files = (v: (l: string) => Variant) =>
      Object.fromEntries(
        lines.map(({ path, line }) => [path, render(v(line))]),
      );
    const sinceRef = await buildMilestoneHistory(
      dir,
      [
        {
          onMain: true,
          subject: BASE_SUBJECT,
          files: files((l) => ({ aboveFirst: l, editFirst: true })),
        },
        {
          onMain: false,
          subject: "Name temp files uniquely in the branch",
          files: files((l) => ({ aboveSecond: l, editSecond: true })),
        },
      ],
      Object.fromEntries(lines.map(({ path }) => [path, render()])),
    );
    await git(dir, ["merge", "-q", "--no-edit", "main"]);
    const outcome = await checkDeliveredFixes({
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    });
    result = outcome.status === "regressed" ? outcome.findings : [];
  });
  return result;
}

Deno.test("each declaration shape is recognised when duplicated, scoped by file type", async () => {
  const rust = [
    "static COUNTER: AtomicUsize = AtomicUsize::new(0);",
    "pub(crate) static mut TOTAL_SEEN: usize = 0;",
    "const MAX_TRIES: usize = 4;",
    "use std::sync::atomic::{AtomicUsize, Ordering};",
    "pub(super) use crate::paths::unique_name;",
  ];
  const ts = [
    'import { unique } from "./unique.ts";',
    "export function uniqueName() {}",
    "class TempNamer {}",
    "type TempName = string;",
  ];
  const lines = [
    ...rust.map((line, i) => ({ path: `src/rust${i}.rs`, line })),
    ...ts.map((line, i) => ({ path: `src/ts${i}.ts`, line })),
  ];
  const expected = lines.map((l) => `${l.path}\0${l.line}`);
  // Rust items are not declarations in a .ts file, and imports not in .rs.
  const scoped = [
    { path: "src/scoped2.ts", line: "use std::io;" },
    { path: "src/scoped.rs", line: 'import { unique } from "./unique.ts";' },
    { path: "src/scoped2.rs", line: "class TempNamer {}" },
  ];
  const findings = await findingsForDuplicatedLines([...lines, ...scoped]);
  assertEquals(
    findings.map((f) => `${f.path}\0${f.evidence}`).sort(),
    expected.sort(),
  );
  assert(findings.every((f) => f.kind === "duplicates-delivered-line"));
});

Deno.test("an indented TS const is not reported but the same Rust shape is", async () => {
  const line = "    const MAX_SIZE: number = 3;";
  const rustLine = "    const MAX_SIZE: usize = 3;";
  const findings = await findingsForDuplicatedLines([
    { path: "src/indented.ts", line },
    { path: "src/indented.rs", line: rustLine },
  ]);
  assertEquals(
    findings.map((f) => [f.path, f.evidence]),
    [["src/indented.rs", rustLine.trim()]],
  );
});

Deno.test("hostile declaration-lookalike lines are rejected in linear time", async () => {
  const run = 20_000;
  const hostile = [
    `static${" ".repeat(run)}!`,
    `pub(${"a".repeat(run)}`,
    `pub(crate)${" ".repeat(run)}const x`,
    `const ${" ".repeat(run)}!`,
    `use ${"a".repeat(run)}`,
    `import${" ".repeat(run)}`.trimEnd() + "!",
    `export${" ".repeat(run)}!`,
    `const${" ".repeat(run)}!`,
  ];
  const lines = hostile.flatMap((line, i) => [
    { path: `src/hostile${i}.ts`, line },
    { path: `src/hostile${i}.rs`, line },
  ]);
  const started = performance.now();
  assertEquals(await findingsForDuplicatedLines(lines), []);
  assert(
    performance.now() - started < 60_000,
    "hostile lines must not trigger catastrophic backtracking",
  );
});
