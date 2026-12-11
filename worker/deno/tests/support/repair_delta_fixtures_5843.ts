/** Shared source fixtures for the Issue #5843 repair-delta tests. */

export const PORT_OK = `export function parsePort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new RangeError(\`invalid port: \${raw}\`);
  }
  return n;
}
`;
export const PORT_BUGGY = PORT_OK.replace("n > 65535", "n > 6553");
export const PORT_REINDENTED = PORT_OK.replaceAll("  ", "    ");
export const PORT_SWALLOWED = `export function parsePort(raw: string): number {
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
export const PORT_NO_VALIDATION = PORT_OK.replace(
  "!Number.isInteger(n) || n < 1 || n > 65535",
  "!Number.isInteger(n)",
);
export const PORT_WRONG_BOUNDARY = PORT_OK.replace("n > 65535", "n > 65536");
export const PORT_TEST = `import { assertThrows } from "@std/assert";
import { parsePort } from "./port.ts";
Deno.test("rejects 65536", () => {
  assertThrows(() => parsePort("65536"), RangeError);
});
`;
export const PORT_TEST_WEAKENED = PORT_TEST.replace(
  'assertThrows(() => parsePort("65536"), RangeError);',
  "if (1 !== 1) throw new Error();",
);
export const DENO_JSON = `{"test": {"include": ["src/"]}}\n`;
export const DENO_JSON_EXCLUDED =
  `{"test": {"include": ["src/"], "exclude": ["src/port_test.ts"]}}\n`;
