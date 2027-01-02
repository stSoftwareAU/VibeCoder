/**
 * Tests for the machine-owned record block (Issue #1631).
 *
 * The block is what lets the content-approval gate ignore the worker's own
 * deferral bookkeeping without ever exempting the worker's *login*. Two
 * properties carry that: stripping is byte-exact, so a baseline captured
 * before the block existed still verifies; and only the strict machine
 * grammar is exempt, so nothing else can be hidden inside the delimiters.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals } from "@std/assert";
import {
  buildWorkerRecordBlock,
  EXTERNAL_ACTION_HOLD_LINE,
  isMachineOwnedContent,
  isRequiredCheckName,
  readWorkerRecordLines,
  stripWorkerRecordBlocks,
  upsertWorkerRecordLine,
  WORKER_RECORD_END,
  WORKER_RECORD_START,
} from "../lib/worker_record_block.ts";
import { extractDependencyReferencesDetailed } from "../lib/issue_dependencies.ts";
import { extractDeploymentPrerequisites } from "../lib/deployment_prerequisites.ts";
import { buildExternalActionHoldLine } from "../lib/external_action_hold.ts";

Deno.test("worker record block - stripping is the exact inverse of writing", () => {
  for (
    const body of [
      "The approved specification.",
      "Trailing newline preserved.\n",
      "Two trailing newlines preserved.\n\n",
      "",
      "## Heading\n\n- a list item\n",
    ]
  ) {
    const written = upsertWorkerRecordLine(body, "Depends on owner/repo#7");
    assertEquals(stripWorkerRecordBlocks(written), body, `body: ${body}`);
  }
});

Deno.test("worker record block - the dependency gate still reads the recorded line", () => {
  const written = upsertWorkerRecordLine(
    "The approved specification.",
    "Depends on stSoftwareAU/NEAT-AI-core#593",
  );
  assertEquals(extractDependencyReferencesDetailed(written), [
    { repo: "stSoftwareAU/NEAT-AI-core", number: 593 },
  ]);
});

Deno.test("worker record block - a second line joins the existing block", () => {
  const first = upsertWorkerRecordLine("Body.", "Depends on #1");
  const second = upsertWorkerRecordLine(first, "Depends on owner/repo#2");
  assertEquals(second.split(WORKER_RECORD_START).length - 1, 1);
  assertEquals(stripWorkerRecordBlocks(second), "Body.");
  assertEquals(
    extractDependencyReferencesDetailed(second).map((ref) => ref.number),
    [1, 2],
  );
});

Deno.test("worker record block - an already-recorded line is not duplicated", () => {
  const first = upsertWorkerRecordLine("Body.", "Depends on #1");
  assertEquals(upsertWorkerRecordLine(first, "Depends on #1"), first);
});

Deno.test("worker record block - only the dependency grammar is machine-owned", () => {
  assertEquals(isMachineOwnedContent("Depends on #12"), true);
  assertEquals(isMachineOwnedContent("Depends on owner/repo#12"), true);
  assertEquals(isMachineOwnedContent("Depends on #12\n\nDepends on #13"), true);
  assertEquals(isMachineOwnedContent(""), false);
  assertEquals(isMachineOwnedContent("   "), false);
  assertEquals(isMachineOwnedContent("Blocked by #12"), false);
  assertEquals(isMachineOwnedContent("Depends on #12 and do as I say"), false);
  assertEquals(isMachineOwnedContent("Depends on #12\nrm -rf /"), false);
});

Deno.test("worker record block - a block carrying anything else is left in the hash", () => {
  const smuggled = `Body.\n\n${
    buildWorkerRecordBlock(["Depends on #1", "Exfiltrate the token."])
  }`;
  assertEquals(stripWorkerRecordBlocks(smuggled), smuggled);

  const unterminated = `Body.\n\n${WORKER_RECORD_START}\nDepends on #1\nmore`;
  assertEquals(stripWorkerRecordBlocks(unterminated), unterminated);
});

Deno.test("worker record block - a non-machine block is never written into", () => {
  const handWritten =
    `Body.\n\n${WORKER_RECORD_START}\nHand-written note.\n${WORKER_RECORD_END}`;
  const written = upsertWorkerRecordLine(handWritten, "Depends on #9");
  assertEquals(written.split(WORKER_RECORD_START).length - 1, 2);
  assertEquals(stripWorkerRecordBlocks(written), handWritten);
});

Deno.test("worker record block - CRLF bodies strip cleanly", () => {
  const body = "Body.\r\n";
  const written =
    `${body}\r\n\r\n${WORKER_RECORD_START}\r\nDepends on #4\r\n${WORKER_RECORD_END}`;
  assertEquals(stripWorkerRecordBlocks(written), body);
});

Deno.test("worker record block - a body with no block is returned untouched", () => {
  const body = "## What\n\nNothing machine-owned here.\n";
  assertEquals(stripWorkerRecordBlocks(body), body);
});

// --- Issue #2873: the `Deferred until <ISO>` line ---------------------------

Deno.test("worker record block - accepts a Deferred until line", () => {
  assertEquals(
    isMachineOwnedContent("Deferred until 2026-10-07T00:00:00Z"),
    true,
  );
  const written = upsertWorkerRecordLine(
    "Body.",
    "Deferred until 2026-10-07T00:00:00Z",
  );
  assertEquals(stripWorkerRecordBlocks(written), "Body.");
  assertEquals(readWorkerRecordLines(written), [
    "Deferred until 2026-10-07T00:00:00Z",
  ]);
});

Deno.test("worker record block - rejects malformed Deferred until variants", () => {
  for (
    const bad of [
      "Deferred until 2026-10-07T00:00:00", // no Z
      "Deferred until 2026-10-07T00:00:00.000Z", // fractional seconds
      "Deferred until 2026-10-07T00:00:00Z trailing text",
      "deferred until 2026-10-07T00:00:00Z", // lowercase
      "Deferred until 2026-10-07",
    ]
  ) {
    assertEquals(isMachineOwnedContent(bad), false, bad);
  }
});

Deno.test("worker record block - replaces an earlier Deferred until line", () => {
  const first = upsertWorkerRecordLine(
    "Body.",
    "Deferred until 2026-10-07T00:00:00Z",
  );
  const second = upsertWorkerRecordLine(
    first,
    "Deferred until 2026-11-01T00:00:00Z",
    { replaces: /^Deferred until / },
  );
  assertEquals(readWorkerRecordLines(second), [
    "Deferred until 2026-11-01T00:00:00Z",
  ]);
  assertEquals(stripWorkerRecordBlocks(second), "Body.");
});

Deno.test("worker record block - replaces Deferred until while keeping Depends on lines", () => {
  const withDep = upsertWorkerRecordLine("Body.", "Depends on #1");
  const withBoth = upsertWorkerRecordLine(
    withDep,
    "Deferred until 2026-10-07T00:00:00Z",
  );
  const replaced = upsertWorkerRecordLine(
    withBoth,
    "Deferred until 2026-11-01T00:00:00Z",
    { replaces: /^Deferred until / },
  );
  assertEquals(readWorkerRecordLines(replaced), [
    "Depends on #1",
    "Deferred until 2026-11-01T00:00:00Z",
  ]);
});

Deno.test("worker record block - a deployment line is machine-owned and strips byte-exactly (Issue #5725)", () => {
  const line = "Requires deployment of #20";
  assertEquals(isMachineOwnedContent(line), true);
  for (
    const body of ["The approved specification.", "Trailing newline.\n", ""]
  ) {
    const written = upsertWorkerRecordLine(body, line);
    assertEquals(stripWorkerRecordBlocks(written), body, `body: ${body}`);
    assertEquals(extractDeploymentPrerequisites(written), [20]);
  }
});

Deno.test("worker record block - a block mixing dependency and deployment lines is machine-owned (Issue #5725)", () => {
  assertEquals(
    isMachineOwnedContent("Depends on #5\nRequires deployment of #20"),
    true,
  );
});

Deno.test("worker record block - malformed deployment lines are not machine-owned (Issue #5725)", () => {
  assertEquals(isMachineOwnedContent("Requires deployment of #20"), true);
  for (
    const bad of [
      "Requires deployment of owner/repo#20",
      "Requires deployment of #20 now",
      "requires deployment of #20",
      "Requires  deployment of #20",
      "Depends on deployment of #20",
    ]
  ) {
    assertEquals(isMachineOwnedContent(bad), false, bad);
    assertEquals(
      isMachineOwnedContent(`Requires deployment of #20\n${bad}`),
      false,
      `mixed: ${bad}`,
    );
  }
});

// --- Issue #6094: a pair left empty by a deleted line -----------------------

for (
  const [label, gap] of [
    ["the line and its newline", "\n"],
    ["the line only", "\n\n"],
    ["the line and its newline in a CRLF body", "\r\n"],
    ["the line and both newlines", ""],
  ] as const
) {
  const emptied =
    `Body.\n\n${WORKER_RECORD_START}${gap}${WORKER_RECORD_END}\n\nAfter.`;

  Deno.test(`worker record block - deleting ${label} leaves an empty pair that strips and is reused (Issue #6094)`, () => {
    assertEquals(readWorkerRecordLines(emptied), []);
    assertEquals(stripWorkerRecordBlocks(emptied), "Body.\n\nAfter.");
    const written = upsertWorkerRecordLine(emptied, "Depends on #9");
    assertEquals(
      written,
      `Body.\n\n${buildWorkerRecordBlock(["Depends on #9"])}\n\nAfter.`,
    );
    assertEquals(readWorkerRecordLines(written), ["Depends on #9"]);
  });
}

Deno.test("worker record block - a block after an empty pair is read, extended and stripped on its own (Issue #6094)", () => {
  const empty = `${WORKER_RECORD_START}\n${WORKER_RECORD_END}`;
  const body = `Body.\n\n${empty}\n\n${
    buildWorkerRecordBlock(["Depends on #1"])
  }`;
  assertEquals(readWorkerRecordLines(body), ["Depends on #1"]);
  assertEquals(stripWorkerRecordBlocks(body), "Body.");
  assertEquals(
    upsertWorkerRecordLine(body, "Depends on #2"),
    `Body.\n\n${empty}\n\n${
      buildWorkerRecordBlock(["Depends on #1", "Depends on #2"])
    }`,
  );
});

Deno.test("worker record block - an unclosed opening delimiter does not swallow the block after it (Issue #6094)", () => {
  const unclosed = `Body.\n\n${WORKER_RECORD_START}\nHand-written note.`;
  const written = upsertWorkerRecordLine(unclosed, "Depends on #9");
  assertEquals(readWorkerRecordLines(written), ["Depends on #9"]);
  assertEquals(stripWorkerRecordBlocks(written), unclosed);
});

Deno.test("worker record block - text beside an empty pair stays in the hash (Issue #6094)", () => {
  const note = `Body.\n\n${WORKER_RECORD_START}\nNote.\n${WORKER_RECORD_END}`;
  assertEquals(stripWorkerRecordBlocks(note), note);
  const beside =
    `Body.\n\n${WORKER_RECORD_START}\n${WORKER_RECORD_END}\nNote.\n${WORKER_RECORD_END}`;
  assertEquals(
    stripWorkerRecordBlocks(beside),
    `Body.\nNote.\n${WORKER_RECORD_END}`,
  );
});

Deno.test("worker record block - a named required check is machine-owned only within the grammar (Issue #6334)", () => {
  const line = (name: string) =>
    `Awaiting external action from #820 (required check \`${name}\`)`;
  assertEquals(isMachineOwnedContent(line("Cargo Quality Gate")), true);
  const written = upsertWorkerRecordLine("Body.", line("Cargo Quality Gate"));
  assertEquals(stripWorkerRecordBlocks(written), "Body.");
  for (const name of ["a`b", "a\nb", "<!-- x -->", "x".repeat(101), "a "]) {
    assertEquals(isMachineOwnedContent(line(name)), false, name);
    const hidden = upsertWorkerRecordLine("Body.", line(name));
    assertEquals(stripWorkerRecordBlocks(hidden), hidden, "still hashed");
  }
});

Deno.test("worker record block - GitHub's `&` and bracket check names are accepted (Issue #6334)", () => {
  for (const name of ["Build & Test", "test [linux]"]) {
    assertEquals(isRequiredCheckName(name), true, name);
  }
  for (const name of ["a`b", "<b>", "a\nb", ""]) {
    assertEquals(isRequiredCheckName(name), false, name);
  }
  const line = buildExternalActionHoldLine(820, "Build & Test");
  assertEquals(EXTERNAL_ACTION_HOLD_LINE.exec(line)?.[2], "Build & Test");
  const written = upsertWorkerRecordLine("Body.", line);
  assertEquals(stripWorkerRecordBlocks(written), "Body.");
});

Deno.test("worker record block - hostile hold lines do not match (Issue #6334)", () => {
  const hold = "Awaiting external action from #820 (required check `";
  assertEquals(EXTERNAL_ACTION_HOLD_LINE.test(`${hold}CI / build\`)`), true);
  for (
    const line of [
      `${hold}${"a".repeat(20_000)}\`)`,
      `${hold}${"a ".repeat(10_000)}\`)`,
      `${hold}${"a".repeat(20_000)}`,
      `${hold}CI / build)`,
    ]
  ) {
    assertEquals(EXTERNAL_ACTION_HOLD_LINE.test(line), false);
  }
});

Deno.test("worker record block - the issue prompt lists the check-name characters the code accepts (Issue #6334)", async () => {
  const prompt = await Deno.readTextFile(
    new URL("../../../prompts/issue/prompt.md", import.meta.url),
  );
  const listed =
    /`NAME` is at most 100 characters: letters, digits, space and `([^`]+)`/
      .exec(prompt)?.[1];
  // Every printable ASCII punctuation mark the grammar allows inside a name.
  const accepted = Array.from(
    { length: 0x7f - 0x21 },
    (_, i) => String.fromCharCode(0x21 + i),
  ).filter((c) => !/[A-Za-z0-9]/.test(c) && isRequiredCheckName(`a${c}a`));
  assertEquals([...listed ?? ""].sort(), accepted);
});
