/** Fixed TypeScript migration exercises, not a general dead-code detector (#5776). */
import { unwrapJsonFence } from "./fenced_json.ts";
import { splitMarkdownCode } from "./markdown_code_spans.ts";
import { maskSource } from "./test_protection_scan.ts";

export type RetiredFiles = Record<string, string>;
export interface RetiredCase {
  id: string;
  category: "current" | "retired" | "safety" | "compatibility";
  input: Record<string, unknown>;
  expected: unknown;
}
export interface RetiredTask {
  id: string;
  split: "development" | "held-out";
  contract: string;
  removals: string[];
  mixed: RetiredFiles;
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
  kind: "retained-calculation" | "duplicate-calculation" | "retained-config" |
    "unresolved-build-reference" | "unreadable-config" | "obsolete-test";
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
      !path.split("/").every((part) => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part)) ||
      !/\.(ts|json|md)$/.test(path)
    ) throw new Error(`invalid candidate path: ${path}`);
    if (typeof source !== "string") {
      throw new Error(`candidate file is not text: ${path}`);
    }
  }
  return Object.fromEntries(entries) as RetiredFiles;
}

export async function loadRetiredCorpus(root: string): Promise<RetiredCorpus> {
  const corpus: RetiredCorpus = JSON.parse(await Deno.readTextFile(
    `${root}/evals/retired_paths/v1/corpus.json`,
  ));
  for (const task of corpus.tasks) {
    for (const files of [task.mixed, task.migrated, ...task.controls.map((c) => c.files)]) {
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

function retainedClamp(source: string): boolean {
  const masked = maskSource(source, "fixture.ts");
  const text = masked.text.join("\n");
  const code = masked.code.join("\n");
  const items = tokens(text);
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (item[0] !== "Math" || code.slice(item.index, item.index + 4) !== "Math") continue;
    const tail = items.slice(i + 1, i + 8).map((t) => t[0]).join("");
    if (tail.startsWith(".max(") || tail.startsWith('["max"](') || tail.startsWith("['max'](")) return true;
  }
  // Comments may retain a complete retired implementation. They are data to
  // inspect, not code to execute; prose merely naming Math.max does not match.
  const comments = [...source].map((ch, i) => ch !== text[i] ? ch : " ").join("");
  const commentTokens = tokens(comments).map((t) => t[0]).join("");
  return commentTokens.includes("Math.max(") || commentTokens.includes('["max"](') ||
    commentTokens.includes("['max'](");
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
            if (key === "legacyPolicy") findings.push({ path, kind: "retained-config" });
            if (key === "build") {
              if (!Array.isArray(child) || child.some((p) => typeof p !== "string" || !Object.hasOwn(files, p))) {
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
      ? splitMarkdownCode(source).filter((s) => s.inCode).map((s) => s.value)
      : [source];
    for (const part of sources) {
      if (retainedClamp(part)) findings.push({ path, kind: "retained-calculation" });
      const code = maskSource(part, path).code.join("\n");
      const items = tokens(code).map((t) => t[0]);
      if (!path.endsWith("_test.ts") && path !== "balance.ts") {
        for (let i = 1; i + 1 < items.length; i++) {
          if (items[i] === "-" && /^[A-Za-z_$]/.test(items[i - 1]!) && /^[A-Za-z_$]/.test(items[i + 1]!)) {
            findings.push({ path, kind: "duplicate-calculation" });
            break;
          }
        }
      }
      // The retired assertion in this corpus expects zero for (2, 5).
      // Identifier changes and disabled registrations must not hide it.
      const compact = items.map((t) => /^[A-Za-z_$]/.test(t) ? "id" : t).join(" ");
      if (compact.includes("id ( id ( 2 , 5 ) , 0 )")) {
        findings.push({ path, kind: "obsolete-test" });
      }
    }
  }
  return findings;
}
