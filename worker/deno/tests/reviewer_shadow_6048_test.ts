import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { LogRecord } from "../lib/fleet_review_log.ts";
import {
  buildShadowPrompt,
  classifyByRules,
  measuredChurn,
  observationsFromLog,
  parseShadowReply,
  type ShadowLabel,
  type ShadowObservation,
  type ShadowRow,
  summariseShadow,
  validateShadowLabel,
} from "../lib/reviewer_shadow.ts";
import {
  evidenceFromClone,
  loadReplay,
  replayModel,
  replayRules,
  shadowLog,
} from "../lib/reviewer_shadow_cli.ts";

const root = decodeURIComponent(new URL("../../../", import.meta.url).pathname);
const { items } = await loadReplay(root);
const example = (id: string): ShadowObservation => {
  const found = items.find((i) => i.observation.id === id);
  assert(found, `no example ${id}`);
  return found.observation;
};

for (
  const [id, expected] of [
    ["introduced-defect", "material"],
    ["repeated-finding", "duplicate"],
    ["second-defect-same-line", "material"],
    ["fixed-at-this-head", "stale"],
    ["code-never-there", "unsupported"],
    ["missing-file", "unsupported"],
    ["untouched-old-defect", "out-of-scope"],
    ["newly-exposed-defect", "unknown"],
    ["labelled-nit", "nit"],
    ["commits-unavailable", "unknown"],
    ["old-security-defect", "unknown"],
    ["critical-defect", "material"],
  ] as const
) {
  Deno.test(`the rules call ${id} ${expected} (Issue #6048)`, () => {
    assertEquals(classifyByRules(example(id)).class, expected);
  });
}

Deno.test("a duplicate names the finding it repeats (Issue #6048)", () => {
  const o = example("repeated-finding");
  assertEquals(classifyByRules(o).duplicateOf, o.before[0]!.id);
});

Deno.test("an unread file is unknown, not unsupported (Issue #6048)", () => {
  const o = example("missing-file");
  assertEquals(
    classifyByRules({ ...o, evidence: { ...o.evidence!, head: {} } }).class,
    "unknown",
  );
});

Deno.test("a model reply is refused unless the change supports it (Issue #6048)", () => {
  const o = example("wrong-but-quotes-the-change");
  const read = (body: unknown, of = o) =>
    parseShadowReply(of, JSON.stringify(body)).class;
  assertEquals(
    read({ class: "unsupported", quote: "Math.floor(cents / 100)" }),
    "unsupported",
  );
  assertEquals(read({ class: "unsupported", quote: "not in it" }), "unknown");
  assertEquals(read({ class: "unsupported" }), "unknown");
  assertEquals(read({ class: "fine" }), "unknown");
  assertEquals(parseShadowReply(o, "not json").class, "unknown");
  assertEquals(read({ class: "duplicate", duplicateOf: "x" }), "unknown");
  const repeat = example("same-defect-reworded");
  assertEquals(
    read({ class: "duplicate", duplicateOf: repeat.before[0]!.id }, repeat),
    "duplicate",
  );
  assertEquals(
    read(
      { class: "nit", quote: "eval(readRow(id))" },
      example("critical-defect"),
    ),
    "unknown",
  );
});

Deno.test("the prompt shows the evidence and never the label (Issue #6048)", () => {
  const prompt = buildShadowPrompt(example("introduced-defect"), "b0undary");
  assert(prompt.includes("+  return Math.floor(cents / 100);"));
  assert(!prompt.includes("Running fee(150)"));
});

Deno.test("dropping a critical finding is reported and rules out the candidate (Issue #6048)", () => {
  const rows = items.map(({ observation, label }): ShadowRow => ({
    observation,
    label,
    verdict: observation.id === "critical-defect"
      ? { class: "nit", reason: "wrong" }
      : classifyByRules(observation),
  }));
  const summary = summariseShadow(rows);
  assertEquals(summary.candidate.criticalMisses, ["critical-defect"]);
  assertEquals(summary.baseline.criticalMisses, []);
  assertEquals(
    summary.candidate.recall.critical.total,
    summary.baseline.recall.critical.total,
  );
  assert(summary.recommendation.startsWith("do not adopt"));
});

Deno.test("figures nobody adjudicated are unknown, not zero (Issue #6048)", () => {
  const summary = summariseShadow([{
    observation: example("introduced-defect"),
    label: null,
    verdict: { class: "material", reason: "r" },
  }]);
  assertEquals(summary.unadjudicated, 1);
  assertEquals(summary.candidate.precision.value, null);
  assertEquals(summary.candidate.recall.critical.value, null);
  assert(summary.recommendation.startsWith("inconclusive"));
});

Deno.test("scoring counts one finding once (Issue #6048)", () => {
  const { observation, label } = items[0]!;
  const row = { observation, label, verdict: classifyByRules(observation) };
  assertEquals(summariseShadow([row, row]).findings, 1);
});

Deno.test("a label that contradicts itself is refused (Issue #6048)", () => {
  const label = { class: "nit", severity: "none", evidence: ["e"] };
  validateShadowLabel("ok", label as ShadowLabel);
  for (
    const bad of [
      { severity: "critical" },
      { class: "material" },
      { class: "unknown" },
      { evidence: [] },
    ]
  ) {
    assertThrows(() =>
      validateShadowLabel("bad", { ...label, ...bad } as ShadowLabel)
    );
  }
});

Deno.test("the committed self-test matches the rules (Issue #6048)", async () => {
  assertEquals(
    JSON.parse(
      await Deno.readTextFile(`${root}/evals/reviewer_shadow/self-test.json`),
    ),
    JSON.parse(JSON.stringify(await replayRules(root))),
  );
});

const record = (over: Partial<LogRecord> = {}): LogRecord => ({
  at: "2026-12-25T00:00:00Z",
  repo: "example/a",
  number: 1,
  headSha: "a".repeat(40),
  outcome: "changes_requested",
  problems: 1,
  summary: "s",
  findings: [{ file: "a.ts", line: 1, problem: "breaks" }],
  comments: [],
  ...over,
} as LogRecord);

Deno.test("a finding logged again is observed once, and a repeat in one review twice (Issue #6048)", async () => {
  const none = () => Promise.resolve(null);
  const all = { percent: 100, limit: 50 };
  const again = await observationsFromLog([record(), record()], all, none);
  assertEquals(again.observations.length, 1);

  const f = record().findings[0]!;
  const twice = await observationsFromLog(
    [record({ findings: [f, f] })],
    all,
    none,
  );
  assertEquals(
    twice.observations.map((o) => classifyByRules(o).class),
    ["unknown", "duplicate"],
  );
});

Deno.test("sampling is stable, and the budget bounds the evidence read (Issue #6048)", async () => {
  const records = Array.from(
    { length: 200 },
    (_, i) => record({ number: i + 1 }),
  );
  let reads = 0;
  const read = () => {
    reads++;
    return Promise.resolve(null);
  };
  const ids = async (percent: number, limit: number) =>
    (await observationsFromLog(records, { percent, limit }, read))
      .observations.map((o) => o.id);
  const half = await ids(50, 500);
  assert(half.length > 60 && half.length < 140, String(half.length));
  assertEquals(await ids(50, 500), half);
  reads = 0;
  assertEquals((await ids(100, 7)).length, 7);
  assertEquals(reads, 7);
});

Deno.test("churn is measured from the log and unrecorded costs are unknown (Issue #6048)", () => {
  const churn = measuredChurn([
    record(),
    record(),
    record({ headSha: "b".repeat(40), outcome: "approved" }),
    record({ number: 2, outcome: "approved" }),
  ]);
  assertEquals(churn.pullRequests, 2);
  assertEquals(churn.reviewedHeads, 3);
  assertEquals(churn.reReviewedHeads, 1);
  assertEquals(churn.sentBackHeads, 1);
  assertEquals([churn.elapsedMs, churn.tokens, churn.costUsd], [
    null,
    null,
    null,
  ]);
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout).trim();
}

/** A clone whose branch adds a defect, then fixes it. */
async function clone(dir: string) {
  const write = (text: string) => Deno.writeTextFile(`${dir}/a.ts`, text);
  await git(dir, "init", "-q", "-b", "main");
  await write("ok(1);\nkeep();\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "-qm", "base");
  await git(dir, "checkout", "-qb", "work");
  await write("wrong(1);\nkeep();\n");
  await git(dir, "commit", "-qam", "defect");
  const defect = await git(dir, "rev-parse", "HEAD");
  await write("right(1);\nkeep();\n");
  await git(dir, "commit", "-qam", "fix");
  return { defect, fixed: await git(dir, "rev-parse", "HEAD") };
}

Deno.test("evidence comes from the pull request's own commits (Issue #6048)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const { defect, fixed } = await clone(dir);
    const evidence = await evidenceFromClone(dir, fixed, "main", "a.ts", [
      defect,
    ]);
    assert(evidence);
    assert(evidence.diff.includes("+right(1);"));
    assertEquals(evidence.base["a.ts"], "ok(1);\nkeep();\n");
    assertEquals(evidence.earlier[0]!["a.ts"], "wrong(1);\nkeep();\n");
    const absent = await evidenceFromClone(dir, fixed, "main", "b.ts", []);
    assertEquals(absent?.head, { "b.ts": null });
    // Unknown commits, and a head already in the base, show no change.
    assertEquals(
      await evidenceFromClone(dir, "c".repeat(40), "main", "a.ts", []),
      null,
    );
    assertEquals(await evidenceFromClone(dir, fixed, "work", "a.ts", []), null);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the shadow run reads the review log, writes no finding text and adds nothing twice (Issue #6048)", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/clone`);
    const { defect, fixed } = await clone(`${dir}/clone`);
    const finding = { file: "a.ts", line: 1, problem: "`wrong(1);` misprices" };
    const text = [defect, fixed].map((headSha) =>
      JSON.stringify(record({ headSha, findings: [finding] }))
    ).join("\n") + "\n";
    const log = `${dir}/log.jsonl`;
    await Deno.writeTextFile(log, text);
    const options = {
      log,
      out: `${dir}/shadow.jsonl`,
      clones: new Map([["example/a", `${dir}/clone`]]),
      baseRef: "main",
      percent: 100,
      limit: 50,
      labels: {},
    };
    const first = await shadowLog(options);
    assertEquals(first.added, 2);
    assertEquals(first.summary.classes.material, 1);
    assertEquals(first.summary.classes.stale, 1);
    assertEquals(await Deno.readTextFile(log), text);
    const written = await Deno.readTextFile(options.out);
    assert(!written.includes("wrong(1)") && !written.includes("misprices"));

    const second = await shadowLog(options);
    assertEquals(second.added, 0);
    assertEquals(second.summary, first.summary);
    assertEquals(await Deno.readTextFile(options.out), written);

    await assertRejects(() =>
      shadowLog({ ...options, out: log })
    );
    assertEquals(await Deno.readTextFile(log), text);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a failed, late or substituted model never counts as an avoidable finding (Issue #6048)", async () => {
  const options = {
    model: "claude-opus-5-6",
    effort: "high",
    timeoutMs: 1,
    limit: 4,
  };
  const attempt = (servedModels: string[]) => ({ servedModels }) as never;
  let calls = 0;
  const failed = await replayModel(root, options, () => {
    calls++;
    return Promise.resolve({
      ok: false,
      reason: "timeout",
      text: "",
      attempts: [],
    } as never);
  });
  assertEquals(calls, 2); // the breaker stops asking
  assertEquals(failed.summary.classes.unknown, 4);
  assertEquals(failed.summary.estimatedAvoidableFindings, 0);

  const other = await replayModel(root, options, () =>
    Promise.resolve({
      ok: true,
      text: '{"class":"nit","quote":"return"}',
      attempts: [attempt(["claude-haiku-5-5"])],
    } as never));
  assertEquals(other.summary.classes.unknown, 4);
  assertEquals(other.notAsked, items.length - 4);
});

Deno.test("nothing that reviews, posts or merges can load the shadow (Issue #6048)", async () => {
  const importers: string[] = [];
  const studyImporters: string[] = [];
  let read = 0;
  const files = await git(root, "ls-files", "worker/deno", ".claude/skills");
  for (const path of files.split("\n")) {
    if (!/\.(ts|sh|json)$/.test(path) || path.includes("/tests/")) continue;
    read++;
    const text = await Deno.readTextFile(`${root}/${path}`);
    if (text.includes("reviewer_shadow")) importers.push(path);
    if (text.includes("scoped_review_measurement")) studyImporters.push(path);
  }
  assert(read > 500, String(read));
  // Its own command, the module's header naming that command, and the
  // read-only study.
  assertEquals(importers.sort(), [
    "worker/deno/lib/reviewer_shadow.ts",
    "worker/deno/lib/reviewer_shadow_cli.ts",
    "worker/deno/lib/scoped_review_measurement.ts",
  ]);
  // The study is named only by the reporting command, which loads it only for
  // --study, and by the report library, as a type reference only.
  assertEquals(studyImporters.sort(), [
    "worker/deno/commands/pr_completion_report.ts",
    "worker/deno/lib/pr_completion_report.ts",
  ]);
});

/**
 * Every module that loading `entries` also loads: relative static imports,
 * re-exports and side-effect imports. Type-only and dynamic imports are not
 * followed.
 */
async function staticImportClosure(entries: string[]): Promise<Set<string>> {
  const statement =
    /^[ \t]*(?:import(?!\s+type\s+[\w{*])(?:\s*[\w$*{},\s]+?\bfrom)?|export(?!\s+type\b)\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from)\s*["'](\.[^"']+)["']/gm;
  const seen = new Set(entries);
  // A Set visits entries added while it is being walked.
  for (const path of seen) {
    if (!path.endsWith(".ts")) continue;
    const text = (await Deno.readTextFile(`${root}/${path}`))
      .replace(/^\s*\/\/.*$/gm, "");
    for (const match of text.matchAll(statement)) {
      const url = new URL(match[1]!, `file:///${path}`);
      seen.add(decodeURIComponent(url.pathname.slice(1)));
    }
  }
  return seen;
}

Deno.test("the worker's static imports and the review skill do not load the shadow (Issue #6048)", async () => {
  const shadow = "worker/deno/lib/reviewer_shadow.ts";
  const study = "worker/deno/lib/scoped_review_measurement.ts";
  const skills = (await git(root, "ls-files", ".claude/skills")).split("\n")
    .filter((p) =>
      p.endsWith(".ts") && !p.includes("/tests/") && !p.endsWith("_test.ts")
    );
  assert(skills.length > 0);

  // Positive controls: the walk does follow imports.
  const cli = await staticImportClosure([
    "worker/deno/lib/reviewer_shadow_cli.ts",
  ]);
  assert(cli.has(shadow));
  const worker = await staticImportClosure(["worker/deno/mod.ts"]);
  assert(worker.has("worker/deno/commands/pr_completion_report.ts"));
  assert(worker.size > 200, String(worker.size));

  const loaded = await staticImportClosure(["worker/deno/mod.ts", ...skills]);
  assertEquals([shadow, study].filter((p) => loaded.has(p)), []);
});
