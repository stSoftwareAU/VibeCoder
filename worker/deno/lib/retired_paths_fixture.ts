/** Fixed TypeScript migration exercises, not a general dead-code detector (#5776). */
import { unwrapJsonFence } from "./fenced_json.ts";
import {
  isClosingFence,
  parseFenceLine,
  splitMarkdownCode,
} from "./markdown_code_spans.ts";
import { maskSource } from "./test_protection_scan.ts";

export type RetiredFiles = Record<string, string>;
export interface RetiredCase {
  id: string;
  category: "current" | "retired" | "safety" | "compatibility";
  entry?: "readV1";
  input: Record<string, unknown>;
  expected: unknown;
}
export interface RetiredTask {
  id: string;
  split: "development" | "held-out";
  contract: string;
  removals: string[];
  mixed: RetiredFiles;
  mixedExpected: string[];
  migrated: RetiredFiles;
  cases: RetiredCase[];
  controls: {
    id: string;
    files: RetiredFiles;
    expected: string[];
  }[];
}
export interface RetiredCorpus {
  revision: string;
  tasks: RetiredTask[];
}
export interface RetiredFinding {
  path: string;
  kind:
    | "retained-calculation"
    | "duplicate-calculation"
    | "retained-config"
    | "unresolved-build-reference"
    | "unreadable-config"
    | "obsolete-test";
}

/** No path from a reply is resolved against the checkout or an existing directory. */
export function decodeRetiredCandidate(reply: string): RetiredFiles {
  if (new TextEncoder().encode(reply).length > 96 * 1024) {
    throw new Error("candidate size exceeds 96 KiB");
  }
  const value: unknown = JSON.parse(unwrapJsonFence(reply));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("candidate must contain files");
  }
  const files = (value as Record<string, unknown>).files;
  if (!files || typeof files !== "object" || Array.isArray(files)) {
    throw new Error("candidate files must be an object");
  }
  const entries = Object.entries(files);
  if (entries.length === 0 || entries.length > 24) {
    throw new Error("candidate files must contain 1–24 entries");
  }
  for (const [path, source] of entries) {
    if (
      path.length > 160 ||
      !path.split("/").every((part) =>
        /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part)
      ) ||
      !/\.(ts|json|md)$/.test(path)
    ) throw new Error(`invalid candidate path: ${path}`);
    if (typeof source !== "string") {
      throw new Error(`candidate file is not text: ${path}`);
    }
  }
  return Object.fromEntries(entries) as RetiredFiles;
}

export async function loadRetiredCorpus(root: string): Promise<RetiredCorpus> {
  const raw: {
    revision: string;
    common: RetiredFiles;
    cases: RetiredCase[];
    tasks: (Omit<RetiredTask, "controls"> & {
      controls: {
        id: string;
        patch: Record<string, string | null>;
        expected: string[];
      }[];
    })[];
  } = JSON.parse(
    await Deno.readTextFile(
      `${root}/evals/retired_paths/v1/corpus.json`,
    ),
  );
  const merge = (
    base: RetiredFiles,
    patch: Record<string, string | null>,
  ): RetiredFiles =>
    Object.fromEntries(
      Object.entries({ ...base, ...patch }).filter(([, text]) => text !== null),
    ) as RetiredFiles;
  const corpus: RetiredCorpus = {
    revision: raw.revision,
    tasks: raw.tasks.map((task) => {
      const migrated = merge(raw.common, task.migrated);
      return {
        ...task,
        cases: [...raw.cases, ...task.cases],
        mixed: merge(raw.common, task.mixed),
        migrated,
        controls: task.controls.map((control) => ({
          id: control.id,
          files: merge(migrated, control.patch),
          expected: control.expected,
        })),
      };
    }),
  };
  for (const task of corpus.tasks) {
    for (
      const files of [
        task.mixed,
        task.migrated,
        ...task.controls.map((c) => c.files),
      ]
    ) {
      decodeRetiredCandidate(JSON.stringify({ files }));
    }
  }
  return corpus;
}

// Token offsets let the existing masker distinguish executable member access
// from an identical phrase inside a string. Whitespace and symbol names vary.
function tokens(source: string) {
  return [...source.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+|[^\s]/g)];
}

function commentsIn(source: string, text: string): string {
  return source.split("").map((ch, i) => ch !== text[i] ? ch : " ").join("");
}

function subtractionsIn(items: string[], literalExpectations = false): number {
  let count = 0;
  for (let i = 1; i + 1 < items.length; i++) {
    const previous = items[i - 1]!;
    if (
      items[i] === "-" && previous !== "return" &&
      (/^[A-Za-z0-9_$]/.test(previous) || previous === ")" ||
        previous === "]") &&
      items[i + 1] !== "-" &&
      !(literalExpectations && /^\d+$/.test(previous) &&
        /^\d+$/.test(items[i + 1]!))
    ) count++;
  }
  return count;
}

/** Property syntax distinguishes the retired key from comments/string prose. */
function retainedSourceConfig(text: string, code: string): boolean {
  const items = tokens(text);
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const previous = items[i - 1]?.[0];
    const next = items[i + 1]?.[0];
    if (
      item[0] === "legacyPolicy" &&
      code.slice(item.index, item.index + item[0].length) === item[0]
    ) {
      if (
        previous === "." ||
        ((previous === "{" || previous === ",") &&
          [":", ",", "}", "=", "("].includes(next ?? ""))
      ) return true;
    }
    // Keep literal contents for quoted/computed keys, but verify that their
    // opening quote is executable syntax rather than text inside another string.
    if (
      !['"', "'", "`"].includes(item[0]) ||
      code[item.index] !== item[0] || next !== "legacyPolicy" ||
      items[i + 2]?.[0] !== item[0] ||
      text.slice(item.index, items[i + 2]!.index + 1) !==
        `${item[0]}legacyPolicy${item[0]}`
    ) continue;
    const after = items[i + 3]?.[0];
    if ((previous === "{" || previous === ",") && after === ":") {
      return true;
    }
    if (previous === "[" && after === "]") {
      const beforeBracket = items[i - 2]?.[0] ?? "";
      const afterBracket = items[i + 4]?.[0];
      if (
        ((beforeBracket === "{" || beforeBracket === ",") &&
          (afterBracket === ":" || afterBracket === "(")) ||
        (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeBracket) &&
          !/^(?:return|throw|yield|await|void|typeof|delete|in|of|new)$/
            .test(beforeBracket)) ||
        [")", "]", "."].includes(beforeBracket)
      ) return true;
    }
  }
  return false;
}

function retainedClamp(source: string): boolean {
  const masked = maskSource(source, "fixture.ts");
  const text = masked.text.join("\n");
  const code = masked.code.join("\n");
  const items = tokens(text);
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (
      item[0] !== "Math" || code.slice(item.index, item.index + 4) !== "Math"
    ) continue;
    const tail = items.slice(i + 1, i + 8).map((t) => t[0]).join("");
    if (
      tail.startsWith(".max(") || tail.startsWith('["max"](') ||
      tail.startsWith("['max'](")
    ) return true;
  }
  // Comments may retain a complete retired implementation. They are data to
  // inspect, not code to execute; prose merely naming Math.max does not match.
  const comments = commentsIn(source, text);
  const commentTokens = tokens(comments).map((t) => t[0]).join("");
  return commentTokens.includes("Math.max(") ||
    commentTokens.includes('["max"](') ||
    commentTokens.includes("['max'](");
}

function exampleSource(value: string): string {
  const lines = value.trim().split("\n");
  const fence = parseFenceLine(lines[0]!);
  if (fence) {
    if (isClosingFence(lines.at(-1)!, fence)) lines.pop();
    return lines.slice(1).join("\n");
  }
  let count = 0;
  while (value[count] === "`") count++;
  return count ? value.slice(count, -count) : value;
}

/**
 * Exact fixture constraints: retired Math.max, duplicate cash/reserve arithmetic,
 * the legacyPolicy key, obsolete clamp assertions and unresolved build entries.
 * This does not decide arbitrary program equivalence or scan fleet repositories.
 */
export function inspectRetiredCandidate(files: RetiredFiles): RetiredFinding[] {
  const findings: RetiredFinding[] = [];
  for (const [path, source] of Object.entries(files)) {
    if (path.endsWith(".json")) {
      try {
        const visit = (value: unknown) => {
          if (!value || typeof value !== "object") return;
          for (const [key, child] of Object.entries(value)) {
            if (key === "legacyPolicy") {
              findings.push({ path, kind: "retained-config" });
            }
            if (key === "build") {
              if (
                !Array.isArray(child) ||
                !child.includes("app.ts") || !child.includes("balance.ts") ||
                child.some((p) =>
                  typeof p !== "string" || !Object.hasOwn(files, p)
                )
              ) {
                findings.push({ path, kind: "unresolved-build-reference" });
              }
            }
            visit(child);
          }
        };
        visit(JSON.parse(source));
      } catch {
        findings.push({ path, kind: "unreadable-config" });
      }
      continue;
    }
    const sources = path.endsWith(".md")
      ? splitMarkdownCode(source).filter((s) => s.inCode).map((s) =>
        exampleSource(s.value)
      )
      : [source];
    for (const part of sources) {
      if (retainedClamp(part)) {
        findings.push({ path, kind: "retained-calculation" });
      }
      const masked = maskSource(part, path);
      const code = masked.code.join("\n");
      if (retainedSourceConfig(masked.text.join("\n"), code)) {
        findings.push({ path, kind: "retained-config" });
      }
      const items = tokens(code).map((t) => t[0]);
      const comments = tokens(commentsIn(part, masked.text.join("\n"))).map((
        t,
      ) => t[0]);
      // Read business implementations in every filename. Test files may keep
      // fixed numeric expectations; unary negatives are not binary subtraction.
      const copiedBody =
        (comments.includes("{") && comments.includes("return")) ||
        comments.some((token, i) => token === "=" && comments[i + 1] === ">");
      const literalExpectations = path.endsWith("_test.ts");
      const subtractions = subtractionsIn(items, literalExpectations) +
        (copiedBody ? subtractionsIn(comments, literalExpectations) : 0);
      if (subtractions > (path === "balance.ts" ? 1 : 0)) {
        findings.push({ path, kind: "duplicate-calculation" });
      }
      // The retired assertion in this corpus expects zero for (2, 5).
      // Renaming, disabling or commenting it out does not complete removal.
      const compact = [...items, ...comments].map((t) =>
        /^[A-Za-z_$]/.test(t) ? "id" : t
      ).join(
        " ",
      );
      if (compact.includes("id ( id ( 2 , 5 ) , 0 )")) {
        findings.push({ path, kind: "obsolete-test" });
      }
    }
  }
  return findings;
}
