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
  type DeliveredFixGuardOutcome,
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

Deno.test("a repair commit that deletes one duplicated copy is clear and keeps the line once", async () => {
  await withTempDir(async (dir) => {
    const { merged, sinceRef } = await mergedOutcome(
      dir,
      RUST_PATH,
      DUPLICATING_BASE,
      DUPLICATING_BRANCH,
    );
    assertEquals(occurrences(merged, STATIC_LINE), 2, "fixture holds it twice");
    const lines = merged.split("\n");
    lines.splice(lines.lastIndexOf(STATIC_LINE), 1);
    const repaired = lines.join("\n");
    await Deno.writeTextFile(`${dir}/${RUST_PATH}`, repaired);
    await git(dir, ["add", "-A"]);
    await git(dir, [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "-m",
      "Keep one copy of the counter",
    ]);

    const outcome = await checkDeliveredFixes({
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    });

    assertEquals(occurrences(repaired, STATIC_LINE), 1);
    assertEquals(outcome.status, "clear");
  });
});

/** Rust `mod a` and `mod b`, each with room for one inserted line at its top. */
function twoMods(insideA = "", insideB = ""): string {
  const block = (name: string, inside: string) => [
    `mod ${name} {`,
    ...(inside === "" ? [] : [inside]),
    `    fn ${name}_one() {}`,
    ...filler(`${name} body`).map((l) => `    ${l}`),
    "}",
  ];
  return [
    "// mods",
    ...block("a", insideA),
    ...filler("gap"),
    ...block("b", insideB),
  ].join("\n") + "\n";
}

/** One `mod tests` holding two test fns, each with room for a line above it. */
function oneTestsMod(aboveOne = "", aboveTwo = ""): string {
  const at = (line: string) => line === "" ? [] : [line];
  return [
    "mod tests {",
    ...filler("lead").map((l) => `    ${l}`),
    ...at(aboveOne),
    "    fn test_one() {",
    "        one();",
    "    }",
    ...filler("gap").map((l) => `    ${l}`),
    ...at(aboveTwo),
    "    fn test_two() {",
    "        two();",
    "    }",
    "}",
  ].join("\n") + "\n";
}

Deno.test("Rust duplicates are reported only when both copies share one block", async () => {
  await withTempDir(async (dir) => {
    const use = "    use super::*;";
    const indented = `    ${STATIC_LINE}`;
    const sinceRef = await buildMilestoneHistory(
      dir,
      [
        {
          onMain: true,
          subject: BASE_SUBJECT,
          files: {
            "src/mods.rs": twoMods(use, ""),
            "src/fns.rs": render({ insideFirst: indented, editFirst: true }),
            "src/tests.rs": oneTestsMod(indented, ""),
          },
        },
        {
          onMain: false,
          subject: "Name temp files uniquely in the branch",
          files: {
            "src/mods.rs": twoMods("", use),
            "src/fns.rs": render({ insideSecond: indented, editSecond: true }),
            "src/tests.rs": oneTestsMod("", indented),
          },
        },
      ],
      {
        "src/mods.rs": twoMods(),
        "src/fns.rs": render(),
        "src/tests.rs": oneTestsMod(),
      },
    );
    await git(dir, ["merge", "-q", "--no-edit", "main"]);
    const read = (path: string) => Deno.readTextFile(`${dir}/${path}`);
    assertEquals(occurrences(await read("src/mods.rs"), use), 2);
    assertEquals(occurrences(await read("src/fns.rs"), indented), 2);
    assertEquals(occurrences(await read("src/tests.rs"), indented), 2);

    const outcome = await checkDeliveredFixes({
      git: realGit(dir),
      sinceRef,
      baseRef: "main",
    });

    // Separate `mod` blocks and separate fn bodies are legal; one mod is not.
    assertEquals(outcome.status, "regressed");
    if (outcome.status !== "regressed") return;
    assertEquals(
      outcome.findings.map((f) => [f.kind, f.path, f.evidence]),
      [["duplicates-delivered-line", "src/tests.rs", STATIC_LINE]],
    );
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

/** One file per line, all in one history; returns the status and findings. */
async function findingsForDuplicatedLines(
  lines: Array<{ path: string; line: string }>,
): Promise<
  {
    status: DeliveredFixGuardOutcome["status"];
    findings: DeliveredFixFinding[];
  }
> {
  let result: {
    status: DeliveredFixGuardOutcome["status"];
    findings: DeliveredFixFinding[];
  } = { status: "clear", findings: [] };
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
    result = {
      status: outcome.status,
      findings: outcome.status === "regressed" ? outcome.findings : [],
    };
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
  const { status, findings } = await findingsForDuplicatedLines([
    ...lines,
    ...scoped,
  ]);
  assertEquals(status, "regressed");
  assertEquals(
    findings.map((f) => `${f.path}\0${f.evidence}`).sort(),
    expected.sort(),
  );
  assert(findings.every((f) => f.kind === "duplicates-delivered-line"));
});

Deno.test("an indented TS const is not reported, nor an indented Rust const whose copies sit in separate scopes", async () => {
  const line = "    const MAX_SIZE: number = 3;";
  const rustLine = "    const MAX_SIZE: usize = 3;";
  // Each copy sits above a different top-level `fn`, so an unindented
  // `fn first() {` lies between them: separate blocks, not a redefinition.
  const { status, findings } = await findingsForDuplicatedLines([
    { path: "src/indented.ts", line },
    { path: "src/indented.rs", line: rustLine },
  ]);
  assertEquals(status, "clear");
  assertEquals(findings, []);
});

Deno.test("legal duplicates are not reported: TS interface/enum/var, side-effect imports, script-mode functions, Python and Java imports, Python classes", async () => {
  const { status, findings } = await findingsForDuplicatedLines([
    { path: "src/options.ts", line: "interface Options {" },
    { path: "src/mode.ts", line: "enum Mode {" },
    { path: "src/counter.ts", line: "var counter = 0;" },
    { path: "src/tool.py", line: "import os" },
    { path: "src/Tool.java", line: "import java.util.List;" },
    { path: "src/helper.py", line: "class Helper:" },
    { path: "src/setup_imports.ts", line: 'import "./setup.ts";' },
    { path: "src/helper.cjs", line: "function helper() {" },
  ]);
  assertEquals(status, "clear");
  assertEquals(findings, []);
});

Deno.test("hostile declaration-lookalike lines reach their pattern and are rejected", async () => {
  const run = 20_000;
  // Each line is a delivered line (>= 8 chars after trimming) in a file type
  // whose pattern applies, so it reaches that regex and is rejected by it.
  const hostile = [
    // DUPLICABLE_RUST_ITEM
    { ext: "rs", line: `static${" ".repeat(run)}!` },
    { ext: "rs", line: `pub(${"a".repeat(run)}` },
    { ext: "rs", line: `pub(crate)${" ".repeat(run)}const x` },
    { ext: "rs", line: `const ${" ".repeat(run)}!` },
    // DUPLICABLE_RUST_USE
    { ext: "rs", line: `use ${"a".repeat(run)}` },
    { ext: "rs", line: `pub(crate) use ${"a".repeat(run)} x` },
    // DUPLICABLE_IMPORT
    { ext: "ts", line: `import${"a".repeat(run)}` },
    { ext: "ts", line: `import${" ".repeat(run)}"x";` },
    // DUPLICABLE_TOP_LEVEL
    { ext: "ts", line: `export${" ".repeat(run)}!` },
    { ext: "ts", line: `const${" ".repeat(run)}!` },
    { ext: "ts", line: `export ${" ".repeat(run)}const ${" ".repeat(run)}!` },
    // DUPLICABLE_FUNCTION
    { ext: "ts", line: `function${" ".repeat(run)}!` },
  ];
  const lines = hostile.map(({ ext, line }, i) => ({
    path: `src/hostile${i}.${ext}`,
    line,
  }));
  const control = { path: "src/control.rs", line: STATIC_LINE };
  // The output assertion is the guard: catastrophic backtracking would never return.
  const { status, findings } = await findingsForDuplicatedLines([
    ...lines,
    control,
  ]);
  assertEquals(status, "regressed");
  assertEquals(
    findings.map((f) => [f.kind, f.path, f.evidence]),
    [["duplicates-delivered-line", control.path, control.line]],
  );
});

const FS_IMPORT = 'import {\n  readFile,\n} from "node:fs/promises";';
const PATH_IMPORT = 'import {\n  resolve,\n} from "node:path";';

Deno.test("distinct multiline imports added on both sides share an opening line but are not a duplicate", async () => {
  await withTempDir(async (dir) => {
    const { outcome, merged } = await mergedOutcome(
      dir,
      TS_PATH,
      { aboveFirst: FS_IMPORT, editFirst: true },
      { aboveSecond: PATH_IMPORT, editSecond: true },
    );

    assertEquals(occurrences(merged, "import {"), 2, "same opening line twice");
    assertStringIncludes(merged, "node:fs/promises");
    assertStringIncludes(merged, "node:path");
    assertEquals(outcome.status, "clear");
  });
});

Deno.test("the same multiline import added on both sides is regressed, naming its declaration", async () => {
  await withTempDir(async (dir) => {
    const { outcome, merged } = await mergedOutcome(
      dir,
      TS_PATH,
      { aboveFirst: FS_IMPORT, editFirst: true },
      { aboveSecond: FS_IMPORT, editSecond: true },
    );

    assertEquals(occurrences(merged, '} from "node:fs/promises";'), 2);
    assertEquals(outcome.status, "regressed");
    if (outcome.status !== "regressed") return;
    assertEquals(
      outcome.findings.map((f) => [f.kind, f.evidence]),
      [[
        "duplicates-delivered-line",
        'import { readFile, } from "node:fs/promises";',
      ]],
    );
  });
});

Deno.test("a declaration line repeated inside comments or string literals is not a duplicate", async () => {
  const declaration = "const SAMPLE = true;";
  const lookalikes: Array<[string, Variant, Variant]> = [
    [
      "block comments",
      { aboveFirst: `/*\n${declaration}\n*/`, editFirst: true },
      { aboveSecond: `/*\n${declaration}\n*/`, editSecond: true },
    ],
    [
      "template literals",
      {
        aboveFirst: `const DOC_A = \x60\n${declaration}\n\x60;`,
        editFirst: true,
      },
      {
        aboveSecond: `const DOC_B = \x60\n${declaration}\n\x60;`,
        editSecond: true,
      },
    ],
    [
      "a comment beside a real declaration",
      { aboveFirst: `/*\n${declaration}\n*/`, editFirst: true },
      { aboveSecond: declaration, editSecond: true },
    ],
  ];
  for (const [label, base, branch] of lookalikes) {
    await withTempDir(async (dir) => {
      const { outcome, merged } = await mergedOutcome(
        dir,
        TS_PATH,
        base,
        branch,
      );
      assertEquals(occurrences(merged, declaration), 2, label);
      assertEquals(outcome.status, "clear", label);
    });
  }
});

Deno.test("a comment between two real copies does not hide the duplicated declaration", async () => {
  await withTempDir(async (dir) => {
    const declaration = "const SAMPLE = true;";
    const { outcome } = await mergedOutcome(
      dir,
      TS_PATH,
      { aboveFirst: declaration, editFirst: true },
      {
        aboveSecond: `/*\n${declaration}\n*/\n${declaration}`,
        editSecond: true,
      },
    );

    assertEquals(outcome.status, "regressed");
    if (outcome.status !== "regressed") return;
    assertEquals(
      outcome.findings.map((f) => [f.kind, f.evidence]),
      [["duplicates-delivered-line", declaration]],
    );
  });
});

Deno.test("different complete imports binding the same local identifier are regressed", async () => {
  await withTempDir(async (dir) => {
    const { outcome } = await mergedOutcome(
      dir,
      TS_PATH,
      { aboveFirst: FS_IMPORT, editFirst: true },
      {
        aboveSecond: 'import {\n  resolve as readFile,\n} from "node:path";',
        editSecond: true,
      },
    );
    assertEquals(outcome.status, "regressed");
    if (outcome.status !== "regressed") return;
    assertEquals(outcome.findings.map((f) => f.kind), [
      "duplicates-delivered-line",
    ]);
    assertStringIncludes(outcome.findings[0]!.evidence, "readFile");
  });
});

Deno.test("an unterminated lexical scan never falls back to raw comment examples", async () => {
  await withTempDir(async (dir) => {
    const sample = "/*\nconst SAMPLE = true;\n*/";
    const { outcome } = await mergedOutcome(
      dir,
      TS_PATH,
      { aboveFirst: sample, editFirst: true },
      { aboveSecond: sample + "\nconst example = \x60", editSecond: true },
    );
    assertEquals(outcome.status, "clear");
  });
});

Deno.test("repeated TypeScript overload signatures are legal but repeated implementations are not", async () => {
  const signature = "export function identity(value: string): string;";
  const implementation = "export function duplicate() {}";
  const { status, findings } = await findingsForDuplicatedLines([
    { path: "src/overload.ts", line: signature },
    { path: "src/implementation.ts", line: implementation },
  ]);
  assertEquals(status, "regressed");
  assertEquals(
    findings.map((f) => [f.path, f.evidence]),
    [["src/implementation.ts", implementation]],
  );
});

Deno.test("unindented declarations in sibling brace scopes are not duplicates", async () => {
  await withTempDir(async (dir) => {
    const line = "const SAMPLE = true;";
    const block = "{\n" + line + "\n}";
    const { outcome, merged } = await mergedOutcome(
      dir,
      TS_PATH,
      { aboveFirst: block, editFirst: true },
      { aboveSecond: block, editSecond: true },
    );
    assertEquals(occurrences(merged, line), 2);
    assertEquals(outcome.status, "clear");
  });
});
