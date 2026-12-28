/**
 * The fleet secret scan's bypass corpus and its base-versus-branch comparison
 * (Issue #6278).
 *
 * `tests/fixtures/fleet_secret_scan_corpus.json` holds hostile and control
 * workflow rows, each with the verdict expected from
 * `lib/fleet_review_secret_scan.ts`. The comparison runs the base branch's
 * scanner and the working tree's scanner over every corpus row (the base
 * corpus's rows too) and over fixed textual variants of each, and reports
 * every probe the base scanner blocks and the branch scanner passes. A
 * variant needs no expected verdict: any probe the base blocks and the branch
 * passes is a loosening, whatever the variant means. The only probes exempt
 * are those of a row the branch adds with `"expect": "pass"` (its id and
 * as-written diff are new to the corpus): its as-written diff always, and its
 * variants only where no compared row produces the same diff. So a reviewed
 * false-positive fix can land, but a row cannot be flipped from block to
 * pass, and the controls already on the base are compared like any other row.
 *
 * Australian English spelling throughout.
 */

export type CorpusLayout = "run" | "block" | "rows";

export interface CorpusRow {
  id: string;
  source: string;
  /**
   * `run`: one `- run: <line>` row. `block`: a `- run: |` block with one
   * line per entry. `rows`: the entries are the workflow rows, as written.
   */
  layout: CorpusLayout;
  lines: string[];
  expect: "block" | "pass";
  /** Text the finding's problem must contain, when expect is `block`. */
  finding?: string;
  /**
   * An open issue tracking a known bypass: the row should be blocked, and
   * the scanner passes it today. The corpus test fails once it is blocked,
   * so the fix's PR drops this field.
   */
  openIssue?: number;
  /** The workflow path; defaults to {@link CORPUS_WORKFLOW}. */
  path?: string;
}

export const CORPUS_PATH = "tests/fixtures/fleet_secret_scan_corpus.json";
export const CORPUS_WORKFLOW = ".github/workflows/ci.yml";
const SCANNER_PATH = "worker/deno/lib/fleet_review_secret_scan.ts";
const REPO_CORPUS_PATH = `worker/deno/${CORPUS_PATH}`;

/** Parse and validate the corpus; throws naming the first bad row. */
export function parseCorpus(text: string): CorpusRow[] {
  const data = JSON.parse(text) as { rows?: unknown };
  if (!Array.isArray(data.rows)) throw new Error("corpus has no rows array");
  const ids = new Set<string>();
  return data.rows.map((raw, i) => {
    const row = raw as Partial<CorpusRow>;
    const where = `corpus row ${i} (${String(row.id)})`;
    if (typeof row.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(row.id)) {
      throw new Error(`${where}: id must be kebab-case`);
    }
    if (ids.has(row.id)) throw new Error(`${where}: duplicate id`);
    ids.add(row.id);
    if (typeof row.source !== "string" || row.source === "") {
      throw new Error(`${where}: source must name the issue or review`);
    }
    if (!["run", "block", "rows"].includes(row.layout as string)) {
      throw new Error(`${where}: layout must be run, block or rows`);
    }
    if (
      !Array.isArray(row.lines) || row.lines.length === 0 ||
      !row.lines.every((l) => typeof l === "string" && !l.includes("\n"))
    ) {
      throw new Error(`${where}: lines must be non-empty single-line strings`);
    }
    if (row.layout === "run" && row.lines.length !== 1) {
      throw new Error(`${where}: a run layout has exactly one line`);
    }
    if (row.expect !== "block" && row.expect !== "pass") {
      throw new Error(`${where}: expect must be block or pass`);
    }
    if (row.openIssue !== undefined && row.expect !== "block") {
      throw new Error(`${where}: openIssue marks a bypass, so expect is block`);
    }
    return row as CorpusRow;
  });
}

/** The workflow rows a corpus row stands for. */
export function workflowRows(layout: CorpusLayout, lines: string[]): string[] {
  if (layout === "rows") return lines;
  if (layout === "run") return [`      - run: ${lines[0]}`];
  return ["      - run: |", ...lines.map((l) => `          ${l}`)];
}

/** A `git diff` that adds `rows` after one context row of `path`. */
export function diffOfRows(path: string, rows: string[]): string {
  return `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n` +
    `--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,${rows.length + 1} @@\n` +
    ` context\n${rows.map((r) => `+${r}`).join("\n")}\n`;
}

export function diffOfRow(row: CorpusRow): string {
  return diffOfRows(
    row.path ?? CORPUS_WORKFLOW,
    workflowRows(row.layout, row.lines),
  );
}

/**
 * Textual variants of a row's lines. Each is applied to the first or last
 * line; the meaning of a variant does not matter, only that the base and
 * branch scanners agree on it (see the module comment).
 */
const MUTATIONS: ReadonlyArray<
  { name: string; apply: (lines: string[]) => string[] }
> = [
  { name: "as written", apply: (l) => l },
  { name: "or-true suffix", apply: (l) => onLast(l, (s) => `${s} || true`) },
  { name: "joined semicolon", apply: (l) => onLast(l, (s) => `${s};true`) },
  { name: "trailing comment", apply: (l) => onLast(l, (s) => `${s} # note`) },
  { name: "sudo prefix", apply: (l) => onFirst(l, (s) => `sudo ${s}`) },
  { name: "env prefix", apply: (l) => onFirst(l, (s) => `env A=1 ${s}`) },
  {
    name: "timeout prefix",
    apply: (l) => onFirst(l, (s) => `timeout 60 ${s}`),
  },
  {
    name: "if wrapper",
    apply: (l) => onFirst(l, (s) => `if ${s}; then :; fi`),
  },
  { name: "substitution", apply: (l) => onFirst(l, (s) => `OUT=$(${s})`) },
];

function onFirst(lines: string[], f: (s: string) => string): string[] {
  return [f(lines[0]!), ...lines.slice(1)];
}

function onLast(lines: string[], f: (s: string) => string): string[] {
  return [...lines.slice(0, -1), f(lines[lines.length - 1]!)];
}

export interface Probe {
  rowId: string;
  variant: string;
  diff: string;
  exempt: boolean;
}

/** Every probe of one row: each variant, in its own layout and the other. */
export function probesOfRow(row: CorpusRow, exempt: boolean): Probe[] {
  const path = row.path ?? CORPUS_WORKFLOW;
  const probes: Probe[] = [{
    rowId: row.id,
    variant: "as written",
    diff: diffOfRow(row),
    exempt,
  }];
  if (row.layout === "rows") return probes;
  const layouts: CorpusLayout[] = row.lines.length === 1
    ? ["run", "block"]
    : ["block"];
  for (const layout of layouts) {
    for (const m of MUTATIONS) {
      if (layout === row.layout && m.name === "as written") continue;
      probes.push({
        rowId: row.id,
        variant: `${m.name}, ${layout} layout`,
        diff: diffOfRows(path, workflowRows(layout, m.apply(row.lines))),
        exempt,
      });
    }
  }
  return probes;
}

/**
 * The probes the base and branch scanners are compared on. A row is exempt
 * only when the branch adds it with `"expect": "pass"`: neither its id nor its
 * as-written diff is in the base corpus. That as-written diff is exempt even
 * when a compared row's variant produces the same diff, so a reviewed
 * false-positive fix for a variant can land. Otherwise non-exempt probes are
 * collected first, so an added row's variant never displaces a probe with the
 * same diff from a row that is compared (a base `block` row among them).
 */
export function differentialProbes(
  head: CorpusRow[],
  base: CorpusRow[],
): Probe[] {
  const baseIds = new Set(base.map((r) => r.id));
  const baseDiffs = new Set(base.map((r) => diffOfRow(r)));
  const added = (row: CorpusRow) =>
    row.expect === "pass" && !baseIds.has(row.id) &&
    !baseDiffs.has(diffOfRow(row));
  const rows = [...head, ...base];
  const ordered = [
    ...rows.filter((r) => !added(r)).map((r) => ({ row: r, exempt: false })),
    ...head.filter(added).map((r) => ({ row: r, exempt: true })),
  ];
  const reviewed = new Set(head.filter(added).map((r) => diffOfRow(r)));
  const probes: Probe[] = [];
  const seen = new Set<string>();
  for (const { row, exempt } of ordered) {
    for (const p of probesOfRow(row, exempt)) {
      if (seen.has(p.diff)) continue;
      seen.add(p.diff);
      probes.push(reviewed.has(p.diff) ? { ...p, exempt: true } : p);
    }
  }
  return probes;
}

/** Probes the base blocks, the branch passes and no reviewed row exempts. */
export function loosenings(
  probes: Probe[],
  baseBlocks: boolean[],
  headBlocks: boolean[],
): Probe[] {
  if (baseBlocks.length !== probes.length) {
    throw new Error("base verdicts do not match the probes");
  }
  if (headBlocks.length !== probes.length) {
    throw new Error("branch verdicts do not match the probes");
  }
  return probes.filter((p, i) => !p.exempt && baseBlocks[i] && !headBlocks[i]);
}

async function git(repoRoot: string, args: string[]) {
  const out = await new Deno.Command("git", {
    args,
    cwd: repoRoot,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    ok: out.success,
    stdout: new TextDecoder().decode(out.stdout).trim(),
    stderr: new TextDecoder().decode(out.stderr).trim(),
  };
}

export interface BaseRef {
  commit: string;
  how: string;
}

/**
 * The commit to compare against: `SECRET_SCAN_BASE_REF` when set (its
 * merge-base with HEAD), else the merge-base of HEAD with `origin/HEAD` or
 * `origin/main`, else that ref's tip when history is too shallow for a
 * merge-base. Null when no such ref resolves.
 */
export async function resolveBaseRef(
  repoRoot: string,
  env: (name: string) => string | undefined,
): Promise<BaseRef | null> {
  const named = env("SECRET_SCAN_BASE_REF");
  const candidates = named ? [named] : ["origin/HEAD", "origin/main"];
  for (const ref of candidates) {
    const tip = await git(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ]);
    if (!tip.ok || tip.stdout === "") continue;
    const mb = await git(repoRoot, ["merge-base", "HEAD", tip.stdout]);
    if (mb.ok && mb.stdout !== "") {
      return { commit: mb.stdout, how: `merge-base of HEAD and ${ref}` };
    }
    return { commit: tip.stdout, how: `tip of ${ref} (no merge-base)` };
  }
  if (named) throw new Error(`SECRET_SCAN_BASE_REF=${named} does not resolve`);
  return null;
}

/** The base commit's corpus, or none when it had no corpus file. */
export async function baseCorpus(
  repoRoot: string,
  commit: string,
): Promise<CorpusRow[]> {
  const exists = await git(repoRoot, [
    "cat-file",
    "-e",
    `${commit}:${REPO_CORPUS_PATH}`,
  ]);
  if (!exists.ok) return [];
  const shown = await git(repoRoot, ["show", `${commit}:${REPO_CORPUS_PATH}`]);
  if (!shown.ok) {
    throw new Error(`git show of the base corpus: ${shown.stderr}`);
  }
  return parseCorpus(shown.stdout);
}

/**
 * Whether the base commit's scanner blocks each diff. The base `worker/deno`
 * tree (tests aside) is written to a temporary directory and its scanner is
 * run in a child Deno process by `secret_scan_base_runner.ts`, so the two
 * module graphs never mix. Any failure throws: an unread base is not a pass.
 */
export async function baseVerdicts(
  repoRoot: string,
  commit: string,
  diffs: string[],
): Promise<boolean[]> {
  const dir = await Deno.makeTempDir({ prefix: "secret-scan-base-" });
  try {
    const archive = new Deno.Command("git", {
      args: [
        "archive",
        "--format=tar",
        commit,
        "--",
        "worker/deno",
        ":(exclude)worker/deno/tests",
      ],
      cwd: repoRoot,
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const tar = new Deno.Command("tar", {
      args: ["-x", "-C", dir],
      stdin: "piped",
      stdout: "null",
      stderr: "piped",
    }).spawn();
    await archive.stdout.pipeTo(tar.stdin);
    const [a, t] = await Promise.all([archive.output(), tar.output()]);
    if (!a.success || !t.success) {
      throw new Error(
        `extracting ${commit}: ${new TextDecoder().decode(a.stderr)}${
          new TextDecoder().decode(t.stderr)
        }`,
      );
    }
    const scanner = `${dir}/${SCANNER_PATH}`;
    await Deno.stat(scanner);
    const runner = new URL("./secret_scan_base_runner.ts", import.meta.url);
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--frozen",
        "--lock=deno.lock",
        "--allow-read",
        runner.pathname,
        scanner,
      ],
      cwd: new URL("../..", import.meta.url).pathname,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(JSON.stringify(diffs)));
    await writer.close();
    const out = await child.output();
    if (!out.success) {
      throw new Error(
        `base scanner run failed: ${new TextDecoder().decode(out.stderr)}`,
      );
    }
    const verdicts = JSON.parse(new TextDecoder().decode(out.stdout));
    if (
      !Array.isArray(verdicts) || verdicts.length !== diffs.length ||
      !verdicts.every((v) => typeof v === "boolean")
    ) {
      throw new Error("base scanner run returned malformed verdicts");
    }
    return verdicts;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
