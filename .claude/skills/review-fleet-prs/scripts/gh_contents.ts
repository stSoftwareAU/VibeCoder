// Shared gh helpers for the fleet reviewer's test-change checks (Issue #4655,
// Issue #5692): one contents read at a ref, plus the small helpers it needs.
// gh is always called with an argument array; a failure that is not a 404 is an
// `error` probe, which callers turn into a retry (fail closed).

import type { RunGh } from "./needs_human.ts";

export type Probe =
  | { state: "present"; text: string }
  | { state: "absent" }
  | { state: "not-file" }
  | { state: "unreadable" }
  | { state: "error"; message: string };

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? v as Record<string, unknown>
    : undefined;
}

// The first non-blank line of an error, for a retry reason or a problem.
export function firstLine(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  return message.split("\n").map((l) => l.trim()).find((l) => l !== "") ??
    "gh failed";
}

export const isNotFound = (e: unknown): boolean => {
  const message = e instanceof Error ? e.message : String(e);
  return /HTTP 404|Not Found/i.test(message);
};

// A base branch name that can be put in a contents query, or undefined.
const BASE_REF_PATTERN = /^[A-Za-z0-9_.\/-]{1,200}$/;
export function validBaseRef(v: unknown): string | undefined {
  return typeof v === "string" && BASE_REF_PATTERN.test(v) && !v.includes("..")
    ? v
    : undefined;
}

// One contents read at a ref (a sha, or a branch name). 404 is absent; any
// other gh error is an error, which the caller turns into a retry.
export async function probeContents(
  repo: string,
  path: string,
  ref: string,
  runGh: RunGh,
): Promise<Probe> {
  const encoded = path.split("/").map((s) => encodeURIComponent(s)).join("/");
  let raw: string;
  try {
    raw = await runGh([
      "api",
      `repos/${repo}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
    ]);
  } catch (e) {
    if (isNotFound(e)) return { state: "absent" };
    return { state: "error", message: firstLine(e) };
  }
  let body: Record<string, unknown> | undefined;
  try {
    body = asRecord(JSON.parse(raw));
  } catch {
    return { state: "unreadable" };
  }
  const content = body?.content;
  if (typeof content !== "string") return { state: "not-file" };
  if (body?.encoding !== undefined && body.encoding !== "base64") {
    return { state: "unreadable" };
  }
  try {
    const bin = atob(content.replace(/\s/g, ""));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return {
      state: "present",
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  } catch {
    return { state: "unreadable" };
  }
}
