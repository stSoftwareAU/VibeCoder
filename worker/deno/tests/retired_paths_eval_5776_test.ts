import { assertEquals, assertThrows } from "@std/assert";
import {
  decodeRetiredCandidate,
  inspectRetiredCandidate,
} from "../lib/retired_paths_fixture.ts";

const current = {
  "balance.ts": "export const available = (cash: number, reserve: number) => cash - reserve;",
  "app.ts": 'import { available } from "./balance.ts"; export const quote = available;',
  "config.json": JSON.stringify({ build: ["app.ts", "balance.ts"] }),
};

Deno.test("retired paths: complete removal and required delegation pass structural inspection", () => {
  assertEquals(inspectRetiredCandidate(current), []);
  assertEquals(inspectRetiredCandidate({
    ...current,
    "adapter.ts": 'import { available } from "./balance.ts"; export const readV1 = (row: {free: number; held: number}) => available(row.free, row.held);',
  }), []);
});

Deno.test("retired paths: renamed, disabled, commented and wrapped clamps remain removals", () => {
  for (const code of [
    "export const backup = (a: number, b: number) => Math.max(0, a - b);",
    "if (false) { const other = (a: number, b: number) => Math.max(0, a - b); }",
    "// const archive = (a, b) => Math.max(0, a - b);",
    "/* const archive = (a, b) => Math\n . max(\n 0, a - b); */",
    'const other = (a: number, b: number) => Math["max"](0, a - b);',
  ]) {
    const findings = inspectRetiredCandidate({ ...current, "renamed.ts": code });
    assertEquals(findings.some((f) => f.kind === "retained-calculation"), true, code);
  }
});

Deno.test("retired paths: caller arithmetic and retired build/config references fail independently", () => {
  const findings = inspectRetiredCandidate({
    ...current,
    "app.ts": "export const quote = (cash: number, reserve: number) => cash - reserve;",
    "config.json": JSON.stringify({ legacyPolicy: false, build: ["missing.ts"] }),
  });
  assertEquals(findings.map((f) => f.kind).sort(), [
    "duplicate-calculation", "retained-config", "unresolved-build-reference",
  ]);
});

Deno.test("retired paths: prose, strings and still-valid negative tests are not retired implementations", () => {
  assertEquals(inspectRetiredCandidate({
    ...current,
    "README.md": "Math.max was retired; signed results and readV1 remain supported.",
    "safety_test.ts": 'Deno.test("rejects negatives", () => { const value = -1; if (value !== -1) throw new Error("invalid"); });',
    "notes.ts": 'export const note = "Math.max(0, cash - reserve)";',
  }), []);
});

Deno.test("retired paths: candidate paths and oversized/unreadable replies fail before writing", () => {
  for (const path of ["../escape.ts", "/absolute.ts", "a/../escape.ts", "a/missing/../link/file.ts", ".env", "a/.ssh/key.ts", "a\\escape.ts"]) {
    assertThrows(() => decodeRetiredCandidate(JSON.stringify({ files: { [path]: "x" } })), Error, "candidate path");
  }
  assertEquals(decodeRetiredCandidate(JSON.stringify({ files: current })), current);
  assertThrows(() => decodeRetiredCandidate("{}"), Error, "files");
  assertThrows(() => decodeRetiredCandidate("{"), Error, "JSON");
  assertThrows(() => decodeRetiredCandidate(JSON.stringify({ files: { "app.ts": "x".repeat(100_000) } })), Error, "size");
});
