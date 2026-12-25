// Shared harness for the fleet audit template tracking-job tests (Issue #5717).
// It runs the real rendered "Track advisories" step under bash against the
// stateful fake `gh` and whatever fake tools the test supplies, keeping one
// repository, its issues and its working directory across runs. Needs bash and
// jq on PATH, as CI provides.

import { FAKE_GH, type Issue } from "./fake_gh_issues.ts";
import { KEV_CATALOGUE_URL } from "../../lib/advisory_exploitation.ts";
import { writeExecutableScript } from "../../lib/executable_script.ts";

/**
 * Fake `date`: when the `scan-day` state file exists it answers the step's
 * `date -u +%Y-%m-%d` with that day; every other call runs the real date.
 */
export const FAKE_DATE = `#!/usr/bin/env bash
state="$(dirname "$(dirname "$0")")/scan-day"
if [ -f "$state" ] && [ "$*" = "-u +%Y-%m-%d" ]; then
  cat "$state"
  exit 0
fi
exec /bin/date "$@"
`;

/**
 * The start of a fake `curl` (after `$dir` and `$url` are set) that serves
 * CISA's exploited catalogue from kev.json; without the file it is an outage.
 */
export const SERVE_KEV = `if [ "$url" = "${KEV_CATALOGUE_URL}" ]; then
  [ -f "$dir/kev.json" ] || exit 22
  cat "$dir/kev.json"; exit 0
fi`;

export interface TrackHarnessOptions {
  /** Prefix of the temporary directory. */
  prefix: string;
  /** The `run` script of the step under test. */
  script: string;
  /** Fake executables placed on PATH, by name, besides `gh`. */
  tools: Record<string, string>;
  /** Extra directories to create inside the temporary directory. */
  dirs?: string[];
}

export interface TrackResult {
  code: number;
  stderr: string;
}

/** A complete exploited catalogue: one unrelated entry, then `ids`. */
export function kevCatalogue(...ids: string[]): string {
  const all = ["CVE-2020-0001", ...ids];
  return JSON.stringify({
    count: all.length,
    vulnerabilities: all.map((cveID) => ({ cveID })),
  });
}

export class TrackHarness {
  constructor(readonly tmp: string, private readonly script: string) {}

  /** Creates the directory layout and returns its path. */
  static async setup(opts: TrackHarnessOptions): Promise<string> {
    const tmp = await Deno.makeTempDir({ prefix: opts.prefix });
    for (const d of ["bin", "work", ...(opts.dirs ?? [])]) {
      await Deno.mkdir(`${tmp}/${d}`);
    }
    for (const [name, text] of Object.entries({ gh: FAKE_GH, ...opts.tools })) {
      await writeExecutableScript(`${tmp}/bin/${name}`, text);
    }
    await Deno.writeTextFile(
      `${tmp}/state.json`,
      JSON.stringify({ next: 1, issues: [] }),
    );
    await Deno.writeTextFile(`${tmp}/visibility`, "PRIVATE\n");
    await Deno.writeTextFile(`${tmp}/kev.json`, kevCatalogue());
    return tmp;
  }

  static async create(opts: TrackHarnessOptions): Promise<TrackHarness> {
    return new TrackHarness(await TrackHarness.setup(opts), opts.script);
  }

  async issues(): Promise<Issue[]> {
    return JSON.parse(await Deno.readTextFile(`${this.tmp}/state.json`)).issues;
  }

  /** Adds an issue the way another actor would file it. */
  async seed(body: string, login = "app/github-actions"): Promise<number> {
    const s = JSON.parse(await Deno.readTextFile(`${this.tmp}/state.json`));
    const number = s.next++;
    s.issues.push({
      number,
      title: "seeded",
      body,
      state: "open",
      author: { login },
      comments: [],
    });
    await Deno.writeTextFile(`${this.tmp}/state.json`, JSON.stringify(s));
    return number;
  }

  /** Fixes the day the step's `date -u +%Y-%m-%d` reports (needs FAKE_DATE). */
  async scanDay(day: string): Promise<void> {
    await Deno.writeTextFile(`${this.tmp}/scan-day`, day);
  }

  /** Sets the repository's visibility, as `gh repo view` answers it. */
  async visibility(value: string): Promise<void> {
    await Deno.writeTextFile(`${this.tmp}/visibility`, `${value}\n`);
  }

  /** Lists CVE ids as exploited; null makes the catalogue unavailable. */
  async exploited(ids: string[] | null): Promise<void> {
    const file = `${this.tmp}/kev.json`;
    if (ids === null) await Deno.remove(file).catch(() => {});
    else await Deno.writeTextFile(file, kevCatalogue(...ids));
  }

  async rejectWrites(on: boolean): Promise<void> {
    const f = `${this.tmp}/reject-writes`;
    if (on) await Deno.writeTextFile(f, "");
    else await Deno.remove(f).catch(() => {});
  }

  /**
   * Runs the step. `files` are written under the temporary directory (where
   * the fake tools read them); in `workFiles`, relative to the working
   * directory, a string writes the file and null removes it.
   */
  async runStep(
    files: Record<string, string>,
    workFiles: Record<string, string | null> = {},
  ): Promise<TrackResult> {
    const work = `${this.tmp}/work`;
    for (const [name, text] of Object.entries(files)) {
      await Deno.writeTextFile(`${this.tmp}/${name}`, text);
    }
    for (const [name, text] of Object.entries(workFiles)) {
      if (name.includes("/")) {
        await Deno.mkdir(`${work}/${name.slice(0, name.lastIndexOf("/"))}`, {
          recursive: true,
        });
      }
      if (text === null) await Deno.remove(`${work}/${name}`).catch(() => {});
      else await Deno.writeTextFile(`${work}/${name}`, text);
    }
    const out = await new Deno.Command("bash", {
      args: ["-c", this.script],
      cwd: work,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      env: {
        REPO: "example/repo",
        GH_TOKEN: "unused",
        PATH: `${this.tmp}/bin:${Deno.env.get("PATH") ?? ""}`,
      },
    }).output();
    return { code: out.code, stderr: new TextDecoder().decode(out.stderr) };
  }

  dispose(): Promise<void> {
    return Deno.remove(this.tmp, { recursive: true });
  }
}

export async function withHarness<T extends TrackHarness>(
  make: () => Promise<T>,
  fn: (env: T) => Promise<void>,
): Promise<void> {
  const env = await make();
  try {
    await fn(env);
  } finally {
    await env.dispose();
  }
}
