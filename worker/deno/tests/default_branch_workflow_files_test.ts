/**
 * Tests for default_branch_workflow_files.ts (Issue #6567). The gh stub answers
 * by endpoint and throws on an unexpected one. Listing entries (`name`, `path`,
 * `type`) are trimmed from `gh api repos/stSoftwareAU/VibeCoder/contents/.github`;
 * the 404 text is what `gh api` printed for a missing contents path.
 */

import { assert, assertEquals } from "@std/assert";
import { readDefaultBranchWorkflowFiles } from "../lib/default_branch_workflow_files.ts";

const REPO = "owner/repo";
const WORKFLOWS = `repos/${REPO}/contents/.github/workflows`;
const ACTIONS = `repos/${REPO}/contents/.github/actions`;
const NOT_FOUND = new Error("gh: Not Found (HTTP 404)");

const dir = (name: string) => ({
  name,
  path: `.github/actions/${name}`,
  type: "dir",
});
const ACTION = "runs:\n  using: composite\n  steps: []\n";

function fakeGh(answers: Record<string, string | Error>) {
  const calls: string[][] = [];
  const gh = (args: string[]): Promise<string> => {
    calls.push(args);
    assertEquals(args[0], "api");
    for (const flag of ["-X", "-f", "-F", "--method"]) {
      assert(!args.includes(flag), `unexpected ${flag}`);
    }
    const endpoint = args[1]!;
    assert(!endpoint.includes("secrets"));
    const answer = answers[endpoint];
    if (answer === undefined) {
      return Promise.reject(new Error(`unexpected call ${endpoint}`));
    }
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  };
  return { gh, calls, endpoints: () => calls.map((c) => c[1]) };
}

const WITH_WORKFLOW = {
  [WORKFLOWS]: JSON.stringify([
    { name: "ci.yml", path: ".github/workflows/ci.yml", type: "file" },
  ]),
  [`${WORKFLOWS}/ci.yml`]: "on: push\njobs: {}\n",
};

Deno.test("readDefaultBranchWorkflowFiles - workflows and composite actions, sorted", async () => {
  const { gh, calls } = fakeGh({
    ...WITH_WORKFLOW,
    [ACTIONS]: JSON.stringify([
      dir("setup"),
      dir("build"),
      dir("empty"),
      { name: "README.md", type: "file" },
    ]),
    [`${ACTIONS}/setup/action.yml`]: ACTION,
    [`${ACTIONS}/build/action.yml`]: NOT_FOUND,
    [`${ACTIONS}/build/action.yaml`]: "a: [unclosed",
    [`${ACTIONS}/empty/action.yml`]: NOT_FOUND,
    [`${ACTIONS}/empty/action.yaml`]: NOT_FOUND,
  });
  const read = await readDefaultBranchWorkflowFiles(REPO, gh);
  assert(read.ok);
  assertEquals(read.files.map((f) => [f.path, f.kind]), [
    [".github/actions/build/action.yaml", "composite-action"],
    [".github/actions/setup/action.yml", "composite-action"],
    [".github/workflows/ci.yml", "workflow"],
  ]);
  assertEquals(read.files[0]!.parsed, null);
  assertEquals(read.files[0]!.rawText, "a: [unclosed");
  assertEquals(read.files[1]!.parsed, {
    runs: { using: "composite", steps: [] },
  });
  const raw = calls.find((c) => c[1] === `${ACTIONS}/setup/action.yml`);
  assertEquals(raw?.slice(2), [
    "-H",
    "Accept: application/vnd.github.raw+json",
  ]);
});

Deno.test("readDefaultBranchWorkflowFiles - no .github/actions means none", async () => {
  const { gh } = fakeGh({ ...WITH_WORKFLOW, [ACTIONS]: NOT_FOUND });
  const read = await readDefaultBranchWorkflowFiles(REPO, gh);
  assert(read.ok);
  assertEquals(read.files.map((f) => f.path), [".github/workflows/ci.yml"]);
});

Deno.test("readDefaultBranchWorkflowFiles - a name outside the allow-list is never fetched", async () => {
  const { gh, endpoints } = fakeGh({
    ...WITH_WORKFLOW,
    [ACTIONS]: JSON.stringify([dir(".."), dir("a b"), dir("x?ref=evil")]),
  });
  const read = await readDefaultBranchWorkflowFiles(REPO, gh);
  assert(read.ok);
  assertEquals(read.files.length, 1);
  assertEquals(endpoints(), [WORKFLOWS, `${WORKFLOWS}/ci.yml`, ACTIONS]);
});

const failures: Array<[string, Record<string, string | Error>, string]> = [
  [
    "the workflow listing fails",
    { [WORKFLOWS]: new Error("gh: HTTP 403: Forbidden") },
    "HTTP 403",
  ],
  [
    "the actions listing fails",
    { ...WITH_WORKFLOW, [ACTIONS]: new Error("gh: HTTP 500") },
    "HTTP 500",
  ],
  [
    "the actions listing is not a directory",
    { ...WITH_WORKFLOW, [ACTIONS]: '{"name":"actions","type":"file"}' },
    "not a directory",
  ],
  [
    "the actions listing is not JSON",
    { ...WITH_WORKFLOW, [ACTIONS]: "<html>" },
    "could not list .github/actions",
  ],
  [
    "a listing entry has no name",
    { ...WITH_WORKFLOW, [ACTIONS]: '[{"type":"dir"}]' },
    "malformed",
  ],
  [
    "an action file read fails",
    {
      ...WITH_WORKFLOW,
      [ACTIONS]: JSON.stringify([dir("setup")]),
      [`${ACTIONS}/setup/action.yml`]: new Error("gh: HTTP 502"),
    },
    "HTTP 502",
  ],
  [
    "there are more than 100 action directories",
    {
      ...WITH_WORKFLOW,
      [ACTIONS]: JSON.stringify(
        Array.from({ length: 101 }, (_, i) => dir(`a${i}`)),
      ),
    },
    "101 action directories",
  ],
];

for (const [label, answers, cause] of failures) {
  Deno.test(`readDefaultBranchWorkflowFiles - not ok when ${label}`, async () => {
    const { gh } = fakeGh(answers);
    const read = await readDefaultBranchWorkflowFiles(REPO, gh);
    assert(!read.ok);
    assert(read.error.includes(cause), read.error);
  });
}
