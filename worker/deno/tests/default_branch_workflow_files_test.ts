/**
 * Tests for default_branch_workflow_files.ts (Issue #6567). The gh stub answers
 * by endpoint, throws on an unexpected one and, like the API, wraps a file in a
 * base64 envelope unless the raw media type is asked for. Listing entries (`name`, `path`,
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
const file = (name: string) => ({ name, type: "file" });
const listing = (...entries: unknown[]) => JSON.stringify(entries);
const workflow = (...uses: string[]) =>
  "on: push\njobs:\n  a:\n    steps:\n" +
  uses.map((u) => `      - uses: ${u}\n`).join("");
const composite = (...uses: string[]) =>
  "runs:\n  using: composite\n  steps:\n" +
  uses.map((u) => `    - uses: ${u}\n`).join("");
const contents = (path: string) => `repos/${REPO}/contents/${path}`;

function fakeGh(answers: Record<string, string | Error>) {
  const gh = (args: string[]): Promise<string> => {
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
    if (answer instanceof Error) return Promise.reject(answer);
    const envelope = /\.ya?ml$/.test(endpoint) &&
      !args.includes("Accept: application/vnd.github.raw+json");
    return Promise.resolve(
      envelope
        ? JSON.stringify({ encoding: "base64", content: btoa(answer) })
        : answer,
    );
  };
  return { gh };
}

const WITH_WORKFLOW = {
  [WORKFLOWS]: JSON.stringify([
    { name: "ci.yml", path: ".github/workflows/ci.yml", type: "file" },
  ]),
  [`${WORKFLOWS}/ci.yml`]: "on: push\njobs: {}\n",
};

Deno.test("readDefaultBranchWorkflowFiles - workflows and composite actions, sorted", async () => {
  const { gh } = fakeGh({
    ...WITH_WORKFLOW,
    [ACTIONS]: listing(
      dir("setup"),
      dir("build"),
      dir("empty"),
      file("README.md"),
    ),
    [`${ACTIONS}/setup`]: listing(file("action.yml")),
    [`${ACTIONS}/setup/action.yml`]: ACTION,
    [`${ACTIONS}/build`]: listing(file("action.yaml")),
    [`${ACTIONS}/build/action.yaml`]: "a: [unclosed",
    [`${ACTIONS}/empty`]: listing(file("README.md")),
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
  assertEquals(read.unread, []);
});

Deno.test("readDefaultBranchWorkflowFiles - no .github/actions means none", async () => {
  const { gh } = fakeGh({ ...WITH_WORKFLOW, [ACTIONS]: NOT_FOUND });
  const read = await readDefaultBranchWorkflowFiles(REPO, gh);
  assert(read.ok);
  assertEquals(read.files.map((f) => f.path), [".github/workflows/ci.yml"]);
});

Deno.test("readDefaultBranchWorkflowFiles - a name outside the allow-list is never fetched", async () => {
  const { gh } = fakeGh({
    ...WITH_WORKFLOW,
    [WORKFLOWS]: listing(file("ci.yml"), file("Release build.yml")),
    [ACTIONS]: listing(dir(".."), dir("a b"), dir("x?ref=evil")),
  });
  const read = await readDefaultBranchWorkflowFiles(REPO, gh);
  assert(read.ok);
  assertEquals(read.files.map((f) => f.path), [".github/workflows/ci.yml"]);
  assertEquals(read.unread, [
    ".github/actions/..",
    ".github/actions/a b",
    ".github/actions/x?ref=evil",
    ".github/workflows/Release build.yml",
  ]);
});

Deno.test("readDefaultBranchWorkflowFiles - actions are read at any depth", async () => {
  const { gh } = fakeGh({
    ...WITH_WORKFLOW,
    [ACTIONS]: listing(file("action.yml"), dir("group")),
    [`${ACTIONS}/action.yml`]: ACTION,
    [`${ACTIONS}/group`]: listing(
      { name: "deep", type: "dir" },
      { name: "a b", type: "dir" },
    ),
    [`${ACTIONS}/group/deep`]: listing(file("action.yaml"), file("action.yml")),
    [`${ACTIONS}/group/deep/action.yml`]: ACTION,
  });
  const read = await readDefaultBranchWorkflowFiles(REPO, gh);
  assert(read.ok);
  assertEquals(read.files.map((f) => f.path), [
    ".github/actions/action.yml",
    ".github/actions/group/deep/action.yml",
    ".github/workflows/ci.yml",
  ]);
  assertEquals(read.unread, [".github/actions/group/a b"]);
});

Deno.test("readDefaultBranchWorkflowFiles - local actions outside .github/actions are followed", async () => {
  const { gh } = fakeGh({
    ...WITH_WORKFLOW,
    [`${WORKFLOWS}/ci.yml`]: workflow(
      "./tools/lint/",
      "./built-later",
      "actions/checkout@v4",
    ) + "  b:\n    uses: ./.github/workflows/ci.yml\n",
    [ACTIONS]: listing(dir("setup")),
    [`${ACTIONS}/setup`]: listing(file("action.yml")),
    [`${ACTIONS}/setup/action.yml`]: composite(
      "./tools/inner",
      "./.github/actions/setup",
    ),
    [contents("tools/lint/action.yml")]: composite("./tools/inner"),
    [contents("tools/inner/action.yml")]: NOT_FOUND,
    [contents("tools/inner/action.yaml")]: composite("./tools/lint"),
    [contents("built-later/action.yml")]: NOT_FOUND,
    [contents("built-later/action.yaml")]: NOT_FOUND,
  });
  const read = await readDefaultBranchWorkflowFiles(REPO, gh);
  assert(read.ok, read.ok ? "" : read.error);
  assertEquals(read.files.map((f) => [f.path, f.kind]), [
    [".github/actions/setup/action.yml", "composite-action"],
    [".github/workflows/ci.yml", "workflow"],
    ["tools/inner/action.yaml", "composite-action"],
    ["tools/lint/action.yml", "composite-action"],
  ]);
  assertEquals(read.unread, []);
});

Deno.test("readDefaultBranchWorkflowFiles - an unsafe local action path is named, never fetched", async () => {
  const { gh } = fakeGh({
    ...WITH_WORKFLOW,
    [`${WORKFLOWS}/ci.yml`]: workflow(
      "./a/../b",
      "./a//b",
      ".//etc",
      "./x?ref=evil",
      "./../x",
    ),
    [ACTIONS]: NOT_FOUND,
  });
  const read = await readDefaultBranchWorkflowFiles(REPO, gh);
  assert(read.ok, read.ok ? "" : read.error);
  assertEquals(read.files.length, 1);
  assertEquals(read.unread, [
    "../x",
    "/etc",
    "a/../b",
    "a//b",
    "x?ref=evil",
  ]);
});

Deno.test("readDefaultBranchWorkflowFiles - `uses: ./` reads the root action", async () => {
  for (const name of ["action.yml", "action.yaml", undefined]) {
    const { gh } = fakeGh({
      ...WITH_WORKFLOW,
      [`${WORKFLOWS}/ci.yml`]: workflow("./"),
      [ACTIONS]: NOT_FOUND,
      [contents("action.yml")]: NOT_FOUND,
      [contents("action.yaml")]: NOT_FOUND,
      ...(name ? { [contents(name)]: ACTION } : {}),
    });
    const read = await readDefaultBranchWorkflowFiles(REPO, gh);
    assert(read.ok, read.ok ? "" : read.error);
    assertEquals(
      read.files.map((f) => f.path),
      [
        ".github/workflows/ci.yml",
        ...(name ? [name] : []),
      ].sort(),
    );
    assertEquals(read.unread, []);
  }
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
      [ACTIONS]: listing(dir("setup")),
      [`${ACTIONS}/setup`]: listing(file("action.yml")),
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
  [
    "a nested listing fails",
    {
      ...WITH_WORKFLOW,
      [ACTIONS]: listing(dir("setup")),
      [`${ACTIONS}/setup`]: new Error("gh: HTTP 503"),
    },
    "HTTP 503",
  ],
  [
    "a nested listing is malformed",
    {
      ...WITH_WORKFLOW,
      [ACTIONS]: listing(dir("setup")),
      [`${ACTIONS}/setup`]: "[null]",
    },
    "malformed",
  ],
  [
    "a local action read fails",
    {
      ...WITH_WORKFLOW,
      [`${WORKFLOWS}/ci.yml`]: workflow("./tools"),
      [ACTIONS]: NOT_FOUND,
      [contents("tools/action.yml")]: new Error("gh: HTTP 504"),
    },
    "HTTP 504",
  ],
  [
    "local actions take the directory count past 100",
    {
      ...WITH_WORKFLOW,
      [`${WORKFLOWS}/ci.yml`]: workflow(
        ...Array.from({ length: 101 }, (_, i) => `./t${i}`),
      ),
      [ACTIONS]: NOT_FOUND,
      ...Object.fromEntries(
        Array.from({ length: 101 }, (_, i) => [
          [contents(`t${i}/action.yml`), ACTION],
        ]).flat(),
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
