import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import {
  fileSplitOutIssues,
  MAX_SPLIT_OUTS_PER_ROUND,
  SPLIT_OUT_REQUESTS_FILE,
  splitOutLinkLines,
  takeSplitOutRequests,
} from "../lib/babysitter_split_out.ts";

async function withDir(fn: (dir: string) => Promise<void>) {
  // Canonicalised: readAgentOutput refuses a path whose real path differs
  // (macOS temp roots under /var are symlinked to /private/var).
  const dir = await Deno.realPath(await Deno.makeTempDir());
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeRequests(dir: string, content: string) {
  await Deno.writeTextFile(`${dir}/${SPLIT_OUT_REQUESTS_FILE}`, content);
}

const AUTHORS = { fleetAuthors: ["fleet-bot"] };

async function markerFor(title: string): Promise<string> {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(title.trim().toLowerCase()),
  );
  const key = Array.from(new Uint8Array(d)).map((b) =>
    b.toString(16).padStart(2, "0")
  ).join("").slice(0, 16);
  return `<!-- vibe-split-out key="${key}" -->`;
}

function fakeGh(
  open: {
    number: number;
    title: string;
    body?: string;
    author?: { login: string };
    state?: string;
  }[] = [],
) {
  const created: {
    number: number;
    title: string;
    body: string;
    labels: string[];
  }[] = [];
  let next = 700;
  const gh = (args: string[]): Promise<string> => {
    const valueOf = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    if (args[1] === "list") {
      return Promise.resolve(JSON.stringify(open.map((o) => ({
        url: `https://github.com/o/r/issues/${o.number}`,
        state: "OPEN",
        body: "",
        author: { login: "fleet-bot" },
        ...o,
      }))));
    }
    next++;
    created.push({
      number: next,
      title: valueOf("--title"),
      body: valueOf("--body"),
      labels: args.flatMap((a, i) => a === "--label" ? [args[i + 1]!] : []),
    });
    return Promise.resolve(`https://github.com/o/r/issues/${next}\n`);
  };
  return { gh, creates: () => created };
}

const ok = () => Promise.resolve({ ok: true as const, value: undefined });

Deno.test("takeSplitOutRequests: missing file gives empty list", async () => {
  await withDir(async (dir) => {
    assertEquals(await takeSplitOutRequests(dir), []);
  });
});

Deno.test("takeSplitOutRequests: valid file parsed and removed", async () => {
  await withDir(async (dir) => {
    await writeRequests(
      dir,
      JSON.stringify([{ title: "  Fix A  ", body: "details" }]),
    );
    assertEquals(await takeSplitOutRequests(dir), [
      { title: "Fix A", body: "details" },
    ]);
    assert(!await exists(`${dir}/${SPLIT_OUT_REQUESTS_FILE}`));
  });
});

Deno.test("takeSplitOutRequests: malformed input throws and file is removed", async () => {
  const cases: [string, string][] = [
    [
      JSON.stringify([{ title: "ok", body: "" }, { title: " ", body: "" }]),
      "split-out request 2: title is empty",
    ],
    [
      JSON.stringify([{ title: "a\nb", body: "" }]),
      "split-out request 1: title contains a newline",
    ],
    [JSON.stringify({ title: "x" }), "must be a JSON array"],
  ];
  for (const [content, message] of cases) {
    await withDir(async (dir) => {
      await writeRequests(dir, content);
      await assertRejects(() => takeSplitOutRequests(dir), Error, message);
      assert(!await exists(`${dir}/${SPLIT_OUT_REQUESTS_FILE}`));
    });
  }
});

Deno.test("takeSplitOutRequests: an oversized file is refused and still removed", async () => {
  await withDir(async (dir) => {
    await writeRequests(dir, "x".repeat(64 * 1024 + 1));
    await assertRejects(() => takeSplitOutRequests(dir), Error);
    assert(!await exists(`${dir}/${SPLIT_OUT_REQUESTS_FILE}`));
  });
});

Deno.test("fileSplitOutIssues: files each with idle-task only", async () => {
  const fake = fakeGh();
  const filed = await fileSplitOutIssues(
    "o/r",
    12,
    [
      { title: "One", body: "b1" },
      { title: "Two", body: "b2" },
      { title: "Three", body: "b3" },
    ],
    { gh: fake.gh, ensureLabel: ok, authors: AUTHORS },
  );
  assertEquals(filed.map((f) => f.issue), [701, 702, 703]);
  const creates = fake.creates();
  assertEquals(creates.length, 3);
  for (const c of creates) {
    assertEquals(c.labels, ["idle-task"]);
  }
  assertStringIncludes(creates[0]!.body, "Split out from PR #12");
  const marker = await markerFor("One");
  assertStringIncludes(creates[0]!.body, marker);
});

Deno.test("fileSplitOutIssues: reuses open issue with same title", async () => {
  const fake = fakeGh([{
    number: 55,
    title: "ONE",
    body: await markerFor("one"),
  }]);
  const filed = await fileSplitOutIssues(
    "o/r",
    1,
    [{ title: "one", body: "b" }],
    { gh: fake.gh, ensureLabel: ok, authors: AUTHORS },
  );
  assertEquals(filed, [{ title: "one", issue: 55 }]);
  assertEquals(fake.creates().length, 0);
});

Deno.test("fileSplitOutIssues: caps requests per round", async () => {
  const fake = fakeGh();
  const requests = [1, 2, 3, 4].map((n) => ({ title: `T${n}`, body: "" }));
  const filed = await fileSplitOutIssues("o/r", 1, requests, {
    gh: fake.gh,
    ensureLabel: ok,
    authors: AUTHORS,
  });
  assertEquals(filed.length, MAX_SPLIT_OUTS_PER_ROUND);
  assertEquals(fake.creates().length, 3);
});

Deno.test("fileSplitOutIssues: ensure-label failure files nothing", async () => {
  const fake = fakeGh();
  await assertRejects(
    () =>
      fileSplitOutIssues("o/r", 1, [{ title: "A", body: "" }], {
        gh: fake.gh,
        authors: AUTHORS,
        ensureLabel: () =>
          Promise.resolve({
            ok: false as const,
            error: new Error("boom-label"),
          }),
      }),
    Error,
    "boom-label",
  );
  assertEquals(fake.creates().length, 0);
});

Deno.test("splitOutLinkLines: literal output", () => {
  assertEquals(
    splitOutLinkLines([
      { title: "One", issue: 5 },
      { title: "Two", issue: 6 },
    ]),
    "Split out to #5: One\nSplit out to #6: Two",
  );
});

Deno.test("takeSplitOutRequests: agent markers are neutralised in title and body", async () => {
  await withDir(async (dir) => {
    await writeRequests(
      dir,
      JSON.stringify([{
        title: "Fix <!-- x --> thing",
        body: 'Body <!-- vibe-needs-planning reason="x" --> end',
      }]),
    );
    const request = (await takeSplitOutRequests(dir))[0]!;
    assertEquals(request.title, "Fix <!- - x - -> thing");
    assertEquals(
      request.body,
      'Body <!- - vibe-needs-planning reason="x" - -> end',
    );
    assert(!request.title.includes("<!--"));
    assert(!request.body.includes("<!--"));
  });
});

Deno.test("fileSplitOutIssues: does not reuse an unowned or non-fleet match", async () => {
  const fake = fakeGh([
    { number: 55, title: "one", body: "no marker" },
    {
      number: 56,
      title: "one",
      body: await markerFor("one"),
      author: { login: "stranger" },
    },
  ]);
  const filed = await fileSplitOutIssues(
    "o/r",
    1,
    [{ title: "one", body: "" }],
    {
      gh: fake.gh,
      ensureLabel: ok,
      authors: AUTHORS,
    },
  );
  assertEquals(filed[0]!.issue, 701);
  assertEquals(fake.creates().length, 1);
});
