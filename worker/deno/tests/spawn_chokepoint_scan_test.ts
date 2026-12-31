/**
 * Behaviour the `gh` and `git` spawn chokepoint checks share (Issue #1214),
 * exercised against literal content and real temporary directories.
 *
 * Uses Australian English throughout.
 */

import { assertEquals } from "@std/assert";
import {
  scanContentForGhSpawn,
  scanDirectoriesForGhSpawn,
} from "../lib/gh_spawn_chokepoint_check.ts";
import { scanDirectoriesForGitSpawn } from "../lib/git_spawn_chokepoint_check.ts";

Deno.test("scanContentForGhSpawn - records the line and the trimmed text", async () => {
  const violations = await scanContentForGhSpawn(
    [
      "export function run() {",
      '  return new Deno.Command("gh", { args: ["ps"] });',
      "}",
    ].join("\n"),
    "worker/deno/lib/example.ts",
  );
  assertEquals(violations.length, 1);
  assertEquals(violations[0]?.line, 2);
  assertEquals(
    violations[0]?.text,
    'return new Deno.Command("gh", { args: ["ps"] });',
  );
});

Deno.test("scanContentForGhSpawn - a pattern that does not match yields nothing", async () => {
  const violations = await scanContentForGhSpawn(
    'const c = new Deno.Command("podman", { args });',
    "worker/deno/lib/example.ts",
  );
  assertEquals(violations, []);
});

Deno.test("scanContentForGhSpawn - matches a literal spawn split across lines", async () => {
  const violations = await scanContentForGhSpawn(
    [
      "const c = new Deno.Command(",
      '  "gh",',
      '  { args: ["ps"] },',
      ");",
    ].join("\n"),
    "worker/deno/lib/example.ts",
  );
  assertEquals(violations.length, 1);
  assertEquals(violations[0]?.line, 1);
});

Deno.test("scanContentForGhSpawn - flags a generic wrapper called with the literal binary", async () => {
  const violations = await scanContentForGhSpawn(
    [
      "const result = await runWithTimeout(",
      '  "gh",',
      '  ["ps", "--all"],',
      "  { timeoutMs },",
      ");",
    ].join("\n"),
    "worker/deno/lib/example.ts",
  );
  assertEquals(violations.length, 1);
  assertEquals(violations[0]?.line, 1);
});

Deno.test("scanContentForGhSpawn - flags an indirect spawn in a file that routes the binary", async () => {
  const violations = await scanContentForGhSpawn(
    [
      "function runner(cmd: string[]) {",
      "  const command = new Deno.Command(cmd[0]!, {",
      "    args: cmd.slice(1),",
      "  });",
      "  return command.output();",
      "}",
      'export const ps = () => runner(["gh", "ps"]);',
    ].join("\n"),
    "worker/deno/lib/example.ts",
  );
  assertEquals(violations.length, 1);
  assertEquals(violations[0]?.line, 2);
});

Deno.test("scanContentForGhSpawn - an indirect spawn of another binary is left alone", async () => {
  const violations = await scanContentForGhSpawn(
    [
      "function runner(cmd: string[]) {",
      "  const command = new Deno.Command(cmd[0]!, { args: cmd.slice(1) });",
      "  return command.output();",
      "}",
      'export const ls = () => runner(["podman", "ps"]);',
    ].join("\n"),
    "worker/deno/lib/example.ts",
  );
  assertEquals(violations, []);
});

Deno.test("scanContentForGhSpawn - a file importing the chokepoint is not flagged for indirection", async () => {
  const violations = await scanContentForGhSpawn(
    [
      'import { spawnGh } from "./gh_spawn.ts";',
      "function runner(cmd: string[]) {",
      '  if (cmd[0] === "gh") return spawnGh(cmd.slice(1));',
      "  const command = new Deno.Command(cmd[0]!, { args: cmd.slice(1) });",
      "  return command.output();",
      "}",
      'export const ps = () => runner(["gh", "ps"]);',
    ].join("\n"),
    "worker/deno/lib/example.ts",
  );
  assertEquals(violations, []);
});

Deno.test("scanDirectoriesForGhSpawn - an exempt file skips the indirection rule only", async () => {
  const tmpDir = await Deno.makeTempDir();
  try {
    // The one path the Rust table exempts from the indirection rule.
    const exempt = "worker/deno/setup/prerequisite_install_plan.ts";
    await Deno.mkdir(`${tmpDir}/worker/deno/setup`, { recursive: true });
    const indirect = [
      "const command = new Deno.Command(cmd[0]!, { args: cmd.slice(1) });",
      'export const ps = () => runner(["gh", "ps"]);',
      "",
    ].join("\n");
    await Deno.writeTextFile(`${tmpDir}/${exempt}`, indirect);

    const forgiven = await scanDirectoriesForGhSpawn(tmpDir, [
      "worker/deno/setup",
    ]);
    assertEquals(forgiven.filesScanned, 1);
    assertEquals(forgiven.violations, []);

    // The exempt file's indirection is forgiven; its literal spawn is not.
    await Deno.writeTextFile(
      `${tmpDir}/${exempt}`,
      indirect + 'const c = new Deno.Command("gh", { args });\n',
    );
    const result = await scanDirectoriesForGhSpawn(tmpDir, [
      "worker/deno/setup",
    ]);
    assertEquals(result.violations.map((v) => v.file), [exempt]);
    assertEquals(result.violations[0]?.line, 3);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

/**
 * A tree where `binary` is spawned by two production files, a co-located test
 * and the check's own allow-listed chokepoint.
 */
async function spawnTree(binary: string, chokepoint: string): Promise<string> {
  const tmpDir = await Deno.makeTempDir();
  const lib = `${tmpDir}/worker/deno/lib`;
  await Deno.mkdir(`${lib}/nested`, { recursive: true });
  const spawn = `const c = new Deno.Command("${binary}", { args });\n`;
  for (const name of ["a.ts", "nested/b.ts", "c_test.ts", chokepoint]) {
    await Deno.writeTextFile(`${lib}/${name}`, spawn);
  }
  return tmpDir;
}

Deno.test("scanDirectoriesForGitSpawn - co-located test files are skipped, and only by git", async () => {
  const ghTree = await spawnTree("gh", "gh_spawn.ts");
  const gitTree = await spawnTree("git", "git_timeout.ts");
  try {
    const withTests = await scanDirectoriesForGhSpawn(ghTree, [
      "worker/deno/lib",
    ]);
    assertEquals(withTests.filesScanned, 3);
    assertEquals(withTests.violations.length, 3);

    const withoutTests = await scanDirectoriesForGitSpawn(gitTree, [
      "worker/deno/lib",
    ]);
    assertEquals(
      withoutTests.violations.map((v) => v.file).sort(),
      ["worker/deno/lib/a.ts", "worker/deno/lib/nested/b.ts"],
    );
  } finally {
    await Deno.remove(ghTree, { recursive: true });
    await Deno.remove(gitTree, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// Variable-binary spawns (Issue #1227)
// ---------------------------------------------------------------------------

// The variable-binary suite that used to sit here tested
// `scanContentForVariableBinarySpawn` (Issue #1227), which the indirection
// rules supersede: #1227's signal is #1378's second signal, and #1378
// adds the generic-wrapper signal it never had. Each of its cases has an
// equivalent above — flagging, the generic runner, the delegating module, the
// exemption set — bar the one below, which is ported onto the rules so the
// comment-stripping coverage is not lost with the mechanism.

Deno.test("scanContentForGhSpawn - a comment naming the binary is not an indirect spawn", async () => {
  const scan = (line: string) =>
    scanContentForGhSpawn(
      [
        "/**",
        line,
        " */",
        "const command = new Deno.Command(cmd[0]!, { args });",
      ].join("\n"),
      "worker/deno/lib/example.ts",
    );
  assertEquals(
    await scan(' * Callers use runner(["gh", "ps"]) — never spawn it here.'),
    [],
  );

  // Positive control: the same call as real code is flagged, at the spawn site.
  const violations = await scanContentForGhSpawn(
    [
      "/**",
      " */",
      'runner(["gh", "ps"]);',
      "const command = new Deno.Command(cmd[0]!, { args });",
    ].join("\n"),
    "worker/deno/lib/example.ts",
  );
  assertEquals(violations.map((v) => v.line), [4]);
});
