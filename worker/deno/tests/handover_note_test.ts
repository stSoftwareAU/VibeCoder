/**
 * Tests for the portable handover note (Issue #769).
 *
 * A killed run preserves its code as WIP commits but used to lose its
 * intent: what it did, what it left, and what comes next existed only in
 * the dead session's own transcript, which is host-local and
 * provider-specific. The note is the portable half — a file committed on
 * the claim-locked issue branch that any host and any provider can read.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  buildHandoverNote,
  extractAttemptLines,
  HANDOVER_MARKER,
  MAX_PRIOR_ATTEMPTS,
  writeHandoverNote,
} from "../lib/handover_note.ts";
import { handoverFilePath } from "../lib/preserved_wip_branch.ts";
import { classifyStagedPath } from "../lib/pre_commit_safety.ts";
import { fenceUntrustedIssueText } from "../lib/prompt_delimiter.ts";
import { describeWipCause } from "../lib/wip_checkpoint.ts";
import {
  buildWindDownNotice,
  WIND_DOWN_NOTICE_FILENAME,
} from "../lib/wind_down_notice.ts";

const FACTS = {
  issueNumber: 769,
  branch: "issue-769-commit-a-portable-handover-file",
  cause: "timed-out" as const,
  elapsedSeconds: 3600,
  interruptedAtIso: "2026-09-02T04:05:06Z",
  dirtyFiles: ["worker/deno/lib/handover_note.ts", "README.md"],
  wipCommitSubjects: ["WIP checkpoint: periodic agent progress snapshot"],
  windDownNoticeDelivered: true,
  priorAttempts: [],
};

Deno.test("handover note #769 - a fixed, discoverable, committable path", () => {
  // The writer must use the one shared constant: #770 advertises this path in
  // the release comment and #771 reads it into the resuming prompt, so a
  // writer with its own path would write a file nothing looks for.
  assertEquals(handoverFilePath(769), "docs/archive/handover/issue-769.md");
  // Load-bearing: the note is worthless unless it can actually be committed.
  // The `.vibe/…` path the issue sketched is a hidden path — the enforced
  // `.gitignore` never stages it and the pre-commit gate refuses it, so it
  // would have been dropped in silence.
  assertEquals(classifyStagedPath(handoverFilePath(769)), "safe");
  assertEquals(classifyStagedPath(".vibe/handover/issue-769.md"), "violation");
});

Deno.test("buildHandoverNote #769 - names the cause, branch, what was done and what remains", () => {
  const note = buildHandoverNote(FACTS);
  assertStringIncludes(note, "# Handover — issue #769");
  assertStringIncludes(note, "issue-769-commit-a-portable-handover-file");
  assertStringIncludes(note, "timed out");
  assertStringIncludes(note, "3600s");
  assertStringIncludes(note, "## What was done");
  assertStringIncludes(note, "worker/deno/lib/handover_note.ts");
  assertStringIncludes(
    note,
    "WIP checkpoint: periodic agent progress snapshot",
  );
  assertStringIncludes(note, "## What remains");
  assertStringIncludes(note, "## Known blockers");
  assertStringIncludes(note, "Wind-down notice: delivered");
});

Deno.test("buildHandoverNote #2142 - what remains names the PR summary and its closure block", () => {
  // VibeCoder#2110: the resumed run continued the diff, passed the quality
  // gate, and was permanently failed for a summary nothing told it to write.
  const note = buildHandoverNote(FACTS);
  assertStringIncludes(note, "docs/archive/pr-summaries/pr-summary-769.md");
  assertStringIncludes(note, "## Acceptance Criteria");
  assertStringIncludes(note, "fails at the gate however complete the code is");
});

Deno.test("buildHandoverNote #769 - a scheduled release is not described as a timeout", () => {
  const note = buildHandoverNote({ ...FACTS, cause: "scheduled-release" });
  assertStringIncludes(note, "released on schedule");
  assertEquals(note.includes("timed out"), false, note);
});

Deno.test("buildHandoverNote #769 - carries no host paths, session ids or provider identifiers", () => {
  const note = buildHandoverNote({
    ...FACTS,
    // Absolute paths must never survive into the note, whatever the caller
    // hands it: a Codex worker on another host cannot use them.
    dirtyFiles: [
      "worker/deno/lib/handover_note.ts",
      "/home/vibe/auto-issue-work/VibeCoder/worker/deno/lib/leak.ts",
      "C:\\Users\\vibe\\repo\\leak.ts",
    ],
  }).toLowerCase();
  for (
    const forbidden of [
      "/home/",
      "/users/",
      "/tmp/",
      "/var/",
      "c:\\",
      "session id",
      "session_id",
      "sessionid",
      "--resume",
      "claude",
      "codex",
      "gemini",
      "copilot",
      "${workdir}",
      ".claude-sessions",
    ]
  ) {
    assertEquals(
      note.includes(forbidden),
      false,
      `handover note leaked '${forbidden}':\n${note}`,
    );
  }
});

Deno.test("describeWipCause #769 - every cause has prose the note can print", () => {
  const causes = [
    "timed-out",
    "killed",
    "external-sigterm",
    "scheduled-release",
    "usage-limit",
    "turn-limit",
    "executor-unfinished",
  ] as const;
  const phrases = causes.map(describeWipCause);
  for (const phrase of phrases) assert(phrase.length > 0, phrase);
  assertEquals(new Set(phrases).size, causes.length, "each cause reads apart");
});

Deno.test("buildHandoverNote #769 - carries the structure marker a reader can key on", () => {
  assertStringIncludes(buildHandoverNote(FACTS), HANDOVER_MARKER);
});

Deno.test("buildHandoverNote #769 - a long dirty list is truncated and says so", () => {
  const note = buildHandoverNote({
    ...FACTS,
    dirtyFiles: Array.from({ length: 25 }, (_, i) => `src/file-${i}.ts`),
  });
  assertStringIncludes(note, "src/file-19.ts");
  assertEquals(note.includes("src/file-20.ts"), false, note);
  assertStringIncludes(note, "and 5 more file(s)");
});

Deno.test("buildHandoverNote #769 - non-portable paths are dropped and counted", () => {
  const note = buildHandoverNote({
    ...FACTS,
    dirtyFiles: ["src/kept.ts", "/tmp/dropped.ts", "~/also-dropped.ts"],
  });
  assertStringIncludes(note, "src/kept.ts");
  assertStringIncludes(note, "2 path(s) were omitted");
});

Deno.test("buildHandoverNote #769 - Liquid tags in interpolated content are defused", () => {
  const note = buildHandoverNote({
    ...FACTS,
    wipCommitSubjects: ["fix: escape {% raw %} and {{ site.url }}"],
  });
  assertEquals(note.includes("{%"), false, note);
  assertEquals(note.includes("{{"), false, note);
  assertStringIncludes(note, "{ % raw %} and { { site.url }}");
});

Deno.test("buildHandoverNote #769 - a host path inside a commit subject is stripped", () => {
  const note = buildHandoverNote({
    ...FACTS,
    wipCommitSubjects: [
      "fix: read /home/vibe/auto-issue-work/VibeCoder/worker/deno/x.ts",
      "chore: tidy C:\\Users\\vibe\\repo\\y.ts",
    ],
  });
  assertEquals(note.includes("/home/"), false, note);
  assertEquals(note.includes("C:\\"), false, note);
  assertStringIncludes(note, "<path>");
});

Deno.test("buildHandoverNote #769 - a session id inside a commit subject is stripped", () => {
  const note = buildHandoverNote({
    ...FACTS,
    wipCommitSubjects: [
      "chore: resume 3f2504e0-4f89-11d3-9a0c-0305e82c3301",
      "chore: cache 0123456789abcdef0123456789abcdef",
    ],
  });
  assertEquals(note.includes("3f2504e0-4f89"), false, note);
  assertEquals(note.includes("0123456789abcdef"), false, note);
  assertStringIncludes(note, "<session-id>");
});

Deno.test("buildHandoverNote #769 - an unreadable git state is reported as unknown, never as clean", () => {
  const note = buildHandoverNote({
    ...FACTS,
    dirtyFiles: null,
    wipCommitSubjects: null,
  });
  // The note is a permanent record: "git could not tell us" must never be
  // written down as "the tree was clean" or "no commits were made".
  assertEquals(note.includes("The working tree was clean"), false, note);
  assertEquals(note.includes("No commit was recorded"), false, note);
  assertStringIncludes(note, "could not be inspected");
  assertStringIncludes(note, "commit log could not be read");
  // The attempt is wrapped to the formatter's line width. The joined attempt
  // is what a later claim reads back.
  assertStringIncludes(
    extractAttemptLines(note)[0] ?? "",
    "an unknown number of uncommitted file(s)",
  );
});

Deno.test("buildHandoverNote #769 - the attempt line counts only the files the note lists", () => {
  const note = buildHandoverNote({
    ...FACTS,
    dirtyFiles: ["src/kept.ts", "/tmp/dropped.ts", "~/also-dropped.ts"],
  });
  assertStringIncludes(
    extractAttemptLines(note)[0] ?? "",
    "1 uncommitted file(s) preserved",
  );
  assertEquals(note.includes("3 uncommitted file(s)"), false, note);
});

Deno.test("buildHandoverNote #769 - the structure marker survives the untrusted fencing #771 applies", () => {
  const note = buildHandoverNote(FACTS);
  const fenced = fenceUntrustedIssueText(note, "### handover").join("\n");
  // #771 splices the note into a prompt through this fence, which rewrites
  // `<!--`. A marker mangled before its only consumer reads it is not a
  // machine-readable marker.
  assertStringIncludes(fenced, HANDOVER_MARKER);
});

Deno.test("extractAttemptLines #769 - reads back the attempts a note records", () => {
  const first = buildHandoverNote(FACTS);
  const lines = extractAttemptLines(first);
  assertEquals(lines.length, 1);
  assertStringIncludes(lines[0] ?? "", "2026-09-02T04:05:06Z");
});

Deno.test("extractAttemptLines #769 - reads every attempt line, ignoring other prose", () => {
  const many = [
    "# Handover — issue #769",
    "Some prose that is not an attempt line.",
    "- Branch: `issue-769-something`",
    ...Array.from(
      { length: 10 },
      (_, i) => `- 2026-09-0${(i % 9) + 1}T04:05:06Z — execute timed out`,
    ),
  ].join("\n");
  assertEquals(extractAttemptLines(many).length, 10);
});

Deno.test("writeHandoverNote #769 - writes the note into the clone", async () => {
  const repoPath = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${repoPath}/.git`);
    const outcome = await writeHandoverNote({
      repoPath,
      facts: FACTS,
    });
    assertEquals(outcome.kind, "written");
    assertEquals(outcome.path, handoverFilePath(769));
    const written = await Deno.readTextFile(
      `${repoPath}/${handoverFilePath(769)}`,
    );
    assertStringIncludes(written, "# Handover — issue #769");
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("writeHandoverNote #769 - a second interruption rewrites the note and records the prior attempt", async () => {
  const repoPath = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${repoPath}/.git`);
    await writeHandoverNote({ repoPath, facts: FACTS });
    await writeHandoverNote({
      repoPath,
      facts: {
        ...FACTS,
        cause: "scheduled-release",
        interruptedAtIso: "2026-09-03T09:10:11Z",
        elapsedSeconds: 1800,
      },
    });
    const written = await Deno.readTextFile(
      `${repoPath}/${handoverFilePath(769)}`,
    );
    // Rewritten, not appended: one note, one "this attempt" heading.
    assertEquals(written.split("## This attempt").length - 1, 1);
    assertStringIncludes(written, "## Previous attempts");
    assertStringIncludes(written, "2026-09-03T09:10:11Z");
    assertStringIncludes(written, "2026-09-02T04:05:06Z");
    assertEquals(extractAttemptLines(written).length, 2);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("writeHandoverNote #769 - the prior-attempts tail is bounded", async () => {
  const repoPath = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${repoPath}/.git`);
    for (let i = 1; i <= 6; i++) {
      await writeHandoverNote({
        repoPath,
        facts: {
          ...FACTS,
          interruptedAtIso: `2026-09-0${i}T04:05:06Z`,
        },
      });
    }
    const written = await Deno.readTextFile(
      `${repoPath}/${handoverFilePath(769)}`,
    );
    assertEquals(extractAttemptLines(written).length, MAX_PRIOR_ATTEMPTS + 1);
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("writeHandoverNote #769 - a write failure is reported and logged, never thrown", async () => {
  const repoPath = await Deno.makeTempDir();
  const warnings: string[] = [];
  try {
    await Deno.mkdir(`${repoPath}/.git`);
    // A file where the handover directory must go: the write cannot succeed.
    await Deno.mkdir(`${repoPath}/docs/archive`, { recursive: true });
    await Deno.writeTextFile(`${repoPath}/docs/archive/handover`, "in the way");
    const outcome = await writeHandoverNote({
      repoPath,
      facts: FACTS,
      logger: { info: () => {}, warn: (m: string) => warnings.push(m) },
    });
    assertEquals(outcome.kind, "failed");
    assert(outcome.reason && outcome.reason.length > 0);
    assert(
      warnings.some((w) => w.toLowerCase().includes("handover")),
      `expected a logged warning, got: ${warnings.join(" | ")}`,
    );
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("writeHandoverNote #769 - a path that is not a clone is skipped, not created", async () => {
  const parent = await Deno.makeTempDir();
  const repoPath = `${parent}/never-cloned`;
  try {
    const outcome = await writeHandoverNote({ repoPath, facts: FACTS });
    assertEquals(outcome.kind, "skipped");
    assertEquals(await exists(repoPath), false);
  } finally {
    await Deno.remove(parent, { recursive: true });
  }
});

Deno.test("writeHandoverNote #769 - records the wind-down notice the run was handed", async () => {
  const repoPath = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${repoPath}/.git`);
    await Deno.writeTextFile(
      `${repoPath}/${WIND_DOWN_NOTICE_FILENAME}`,
      "# Run budget: 120s remaining — wind down now",
    );
    await writeHandoverNote({
      repoPath,
      facts: { ...FACTS, windDownNoticeDelivered: undefined },
    });
    const written = await Deno.readTextFile(
      `${repoPath}/${handoverFilePath(769)}`,
    );
    assertStringIncludes(written, "Wind-down notice: delivered");
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("writeHandoverNote #1138 - a gate-refusal notice is not a wind-down warning", async () => {
  // The same file is written in the wider band where only the quality gate no
  // longer fits (Issue #1138). Such a run was never warned it was running out
  // of budget, and the note must not claim it was.
  const repoPath = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${repoPath}/.git`);
    await Deno.writeTextFile(
      `${repoPath}/${WIND_DOWN_NOTICE_FILENAME}`,
      buildWindDownNotice({
        remainingSeconds: 1000,
        elapsedSeconds: 2600,
        extensionsGranted: 1,
      }),
    );
    await writeHandoverNote({
      repoPath,
      facts: { ...FACTS, windDownNoticeDelivered: undefined },
    });
    const written = await Deno.readTextFile(
      `${repoPath}/${handoverFilePath(769)}`,
    );
    assertStringIncludes(written, "Wind-down notice: not delivered");
  } finally {
    await Deno.remove(repoPath, { recursive: true });
  }
});

Deno.test("buildHandoverNote #4129 - a representative note is already deno fmt clean", async () => {
  const prior =
    "2026-09-01T01:02:03Z — execute timed out after 10s; 1 uncommitted file(s) preserved; 0 commit(s) added to the branch";
  const variants = [
    FACTS,
    { ...FACTS, dirtyFiles: null, wipCommitSubjects: null, priorAttempts: [] },
    {
      ...FACTS,
      dirtyFiles: [] as string[],
      wipCommitSubjects: [] as string[],
      windDownNoticeDelivered: false,
      priorAttempts: [],
    },
    { ...FACTS, priorAttempts: [prior] },
  ];
  const dir = await Deno.makeTempDir({ prefix: "handover-fmt-" });
  try {
    for (const [index, facts] of variants.entries()) {
      const note = buildHandoverNote(facts);
      assertEquals(note.endsWith("\n"), true, "trailing newline");
      assertEquals(note.endsWith("\n\n"), false, "one trailing newline");
      const path = `${dir}/note-${index}.md`;
      await Deno.writeTextFile(path, note);
      const check = await new Deno.Command("deno", {
        args: ["fmt", "--check", path],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(
        check.code,
        0,
        new TextDecoder().decode(check.stderr) +
          new TextDecoder().decode(check.stdout),
      );
    }
    const wrapped = buildHandoverNote({ ...FACTS, priorAttempts: [prior] });
    assertEquals(extractAttemptLines(wrapped)[1], prior);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** True when `path` exists. */
async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

Deno.test("buildHandoverNote #6317 - every value the worker copies in is out of cspell's sight", () => {
  // `createBranchName` cuts the slug at 50 characters, so the name can end
  // mid-word; the commit subject, path and gate report carry other words.
  const branch = "issue-6317-hide-the-whole-handover-note-from-the-repos-spel";
  const note = buildHandoverNote({
    ...FACTS,
    branch,
    dirtyFiles: ["docs/archive/handover/issue-6317-bespokeword.md"],
    wipCommitSubjects: ["WIP: tidy the mispeled subjekt"],
    blockedGate: { name: "pre-push gate", output: "Unknown word (gatewrd)" },
  });
  const disable = "<!-- cspell:disable -->";
  const at = note.indexOf(disable);
  assert(at >= 0, "the note must disable cspell");
  assertEquals(note.indexOf(disable, at + 1), -1, "one marker is enough");
  assertEquals(note.includes("cspell:enable"), false);
  for (
    const copied of [
      branch,
      "issue-6317-bespokeword.md",
      "mispeled subjekt",
      "gatewrd",
    ]
  ) {
    const first = note.indexOf(copied);
    assert(first > at, `${copied} must come after the cspell marker`);
  }
  // The resuming run still keys on the marker line, above the disable.
  assert(note.indexOf(HANDOVER_MARKER) < at);
});
