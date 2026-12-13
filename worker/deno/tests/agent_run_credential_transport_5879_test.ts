/**
 * The run credential over real transport (Issue #5879).
 *
 * The credential suites prove the state machine and the shim suite proves the
 * token files reach `gh` and `git credential fill`. Neither makes a git
 * transport or GitHub API call with a renewed token against something that
 * checks it. Here one uninterrupted agent process clones, pushes and calls the
 * API through the real `gh` guard shim against a local fixture GitHub that
 * refuses an expired, revoked, unknown or out-of-scope token, while a fake
 * clock drives the production credential through rotation, transient and
 * permanent refresh failure, revocation, concurrent runs and stop.
 *
 * The suite runs without `--allow-net`, as `deno task test` does: the fixture
 * server is a child process granted `--allow-net=127.0.0.1` only (see
 * `support/token_checking_github_server.ts`), which asks this process for the
 * verdict on every token, and this process makes its own HTTP calls with curl.
 * It also serves `POST /repos/<owner>/<repo>/pulls`, and each bare repository's
 * `pre-receive` hook refuses a push touching `.github/workflows/` unless the
 * token carries `workflows: write`, as GitHub does for a GitHub App.
 *
 * ```mermaid
 * flowchart LR
 *     C["RunCredential<br/>(production minters, FakeClock)"] -- mint --> F["FakeGitHub<br/>(token endpoint)"]
 *     C -- "gh-token / gh-read-token" --> S["gh guard shim"]
 *     A["agent (one bash process)"] -- "git clone / push" --> G["git + credential helper"]
 *     G -- "gh auth git-credential" --> S
 *     A -- "gh issue …" --> S --> T["stub gh: curl"]
 *     G -- "smart HTTP" --> X["fixture GitHub<br/>(git http-backend + API)"]
 *     T -- "REST" --> X
 *     X -. "checks token: issued, unrevoked, unexpired, in scope" .-> C
 * ```
 *
 * Uses Australian English throughout (behaviour, authorisation, etc.).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  AGENT_ISSUE_ROLE_PERMISSIONS,
  type MintedRunToken,
  probeInstallationToken,
  productionRunReadTokenMinter,
  productionRunTokenMinter,
  revokeInstallationToken,
  type RunCredential,
  type RunCredentialDeps,
  startRunCredential,
} from "../lib/agent_run_credential.ts";
import type { FetchFn } from "../lib/github_app_auth.ts";
import {
  type GhGuardShim,
  installGhGuardShim,
  resolveExecutable,
} from "../lib/gh_guard_shim.ts";
import {
  APP_ID,
  FakeClock,
  FakeGitHub,
  INSTALLATION_ID,
  keyFile,
  MINUTE,
  readOrUndefined,
  settle,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

/** A fixed start time (2026-12-09 00:00 UTC) so every expiry is predictable. */
const START = Date.UTC(2026, 11, 9, 0, 0, 0);
const WIDGETS = "acme/widgets";
const GADGETS = "acme/gadgets";
/** The broad token the caller exported; the fixture must never see it. */
const STALE = "ghs_stale_broad";
/** The system directories the agent's PATH searches after the stub `gh`. */
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin";

const PERMISSIONS = {
  run: true,
  read: true,
  write: true,
  env: true,
} as const;

// ---------------------------------------------------------------------------
// The fixture GitHub: git smart HTTP and a sliver of the REST API
// ---------------------------------------------------------------------------

/** What the fixture knows about a token the credential minted. */
interface IssuedToken {
  role: "write" | "read";
  /** The run that minted it. */
  owner: string;
  expiresAt: number;
  /** Repositories a write token reaches; absent for the read token. */
  repositories: readonly string[] | undefined;
  /** The permissions GitHub reported for the token when it was minted. */
  permissions: Readonly<Record<string, string>> | undefined;
}

/** One request the fixture answered. */
interface FixtureRequest {
  kind: "git" | "api";
  access: "read" | "write";
  /** `owner/repo`, or `*` for the installation-wide probe. */
  repo: string;
  /** The token presented, or undefined for an unauthenticated request. */
  token: string | undefined;
  status: number;
}

/** One question the fixture server asks about a request it received. */
interface Question {
  id: number;
  kind: "git" | "api";
  access: "read" | "write";
  repo: string;
  token: string | null;
}

/** The fixture server script; see its header for the protocol. */
const SERVER_SCRIPT = new URL(
  "./support/token_checking_github_server.ts",
  import.meta.url,
);

/**
 * The status `curl` gets for one request, with no proxy and no other
 * environment. The suite runs without `--allow-net`, so every HTTP call this
 * process makes goes through curl.
 */
async function curlStatus(
  url: string,
  authorization: string | null,
  method = "GET",
): Promise<number> {
  const args = ["-sS", "-o", "/dev/null", "-w", "%{http_code}", "-X", method];
  if (authorization !== null) {
    args.push("-H", `Authorization: ${authorization}`);
  }
  const out = await new Deno.Command("curl", {
    args: [...args, url],
    env: { PATH: SYSTEM_PATH },
    clearEnv: true,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  return Number(new TextDecoder().decode(out.stdout));
}

/**
 * A local GitHub that enforces the run's tokens.
 *
 * The server is a child process (`token_checking_github_server.ts`) serving
 * git smart HTTP through the real `git http-backend` and a sliver of the REST
 * API. It asks this object about every request, and this object answers from
 * the fake clock and from what the credential minted and FakeGitHub revoked:
 * a token is accepted only when it was minted here (recorded through
 * {@link recording}), is not revoked, and the clock is before its expiry. The
 * write token reads and writes only the repositories it was minted for; the
 * read token reads every repository and writes none. Anything else is a 401
 * (not ours, revoked or expired) or a 403 (out of scope).
 */
class FixtureGitHub {
  readonly issued = new Map<string, IssuedToken>();
  readonly log: FixtureRequest[] = [];
  readonly base: string;
  readonly #child: Deno.ChildProcess;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #pump: Promise<void>;
  readonly #clock: FakeClock;
  readonly #gh: FakeGitHub;

  private constructor(
    opts: { clock: FakeClock; gh: FakeGitHub },
    child: Deno.ChildProcess,
    port: number,
    lines: AsyncIterator<string>,
  ) {
    this.#clock = opts.clock;
    this.#gh = opts.gh;
    this.#child = child;
    this.#writer = child.stdin.getWriter();
    this.base = `http://127.0.0.1:${port}`;
    this.#pump = this.#answer(lines);
  }

  /** Start the server for the bare repositories under `root`. */
  static async start(opts: {
    clock: FakeClock;
    gh: FakeGitHub;
    root: string;
    httpBackend: string;
  }): Promise<FixtureGitHub> {
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-config",
        "--no-lock",
        "--allow-net=127.0.0.1",
        `--allow-run=${opts.httpBackend}`,
        SERVER_SCRIPT.href,
        opts.root,
        opts.httpBackend,
      ],
      stdin: "piped",
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    const lines = linesOf(child.stdout)[Symbol.asyncIterator]();
    const first = await lines.next();
    if (first.done) {
      await child.stdin.close();
      await child.status;
      throw new Error("the fixture server exited before it listened");
    }
    const { port } = JSON.parse(first.value) as { port: number };
    return new FixtureGitHub(opts, child, port, lines);
  }

  /** Wrap a production minter so every token it returns is registered here. */
  recording(
    role: "write" | "read",
    owner: string,
    mint: () => Promise<MintedRunToken>,
  ): () => Promise<MintedRunToken> {
    return async () => {
      const minted = await mint();
      this.issued.set(minted.token, {
        role,
        owner,
        expiresAt: minted.expiresAt.getTime(),
        repositories: role === "write" ? minted.repositories ?? [] : undefined,
        permissions: minted.permissions,
      });
      return minted;
    };
  }

  /** The status the fixture gives `token` for `access` on `repo`. */
  verdict(
    token: string | undefined,
    repo: string,
    access: "read" | "write",
  ): 200 | 401 | 403 {
    if (token === undefined) return 401;
    const issued = this.issued.get(token);
    if (
      issued === undefined || this.#gh.revoked.includes(token) ||
      this.#clock.now() >= issued.expiresAt
    ) {
      return 401;
    }
    if (repo === "*") return 200;
    if (issued.role === "read") return access === "read" ? 200 : 403;
    return issued.repositories?.includes(repo) ? 200 : 403;
  }

  /** Whether `token` is a write token minted with `workflows: write`. */
  #carriesWorkflows(token: string | undefined): boolean {
    if (token === undefined) return false;
    const issued = this.issued.get(token);
    return issued?.role === "write" &&
      issued.permissions?.workflows === "write";
  }

  /**
   * A fetch that sends `https://api.github.com` requests to the fixture
   * instead, over curl. Only the status is carried back.
   */
  readonly apiFetch: FetchFn = async (input, init) => {
    const status = await curlStatus(
      String(input).replace("https://api.github.com", this.base),
      new Headers(init?.headers).get("Authorization"),
      init?.method ?? "GET",
    );
    return new Response(null, { status });
  };

  /** Stop the server and wait for it to exit. */
  async close(): Promise<void> {
    await this.#writer.close().catch(() => {});
    await this.#pump;
    await this.#child.status;
  }

  /** Answer each question the server asks, logging the request. */
  async #answer(lines: AsyncIterator<string>): Promise<void> {
    for (;;) {
      const next = await lines.next();
      if (next.done) return;
      const q = JSON.parse(next.value) as Question;
      const token = q.token ?? undefined;
      const verdict = this.verdict(token, q.repo, q.access);
      const status = q.kind === "api" && verdict === 200 && q.access === "write"
        ? 201
        : verdict;
      this.log.push({
        kind: q.kind,
        access: q.access,
        repo: q.repo,
        token,
        status,
      });
      await this.#writer.write(
        new TextEncoder().encode(
          `${
            JSON.stringify({
              id: q.id,
              status: verdict,
              workflows: verdict === 200 && this.#carriesWorkflows(token),
            })
          }\n`,
        ),
      );
    }
  }
}

/** The lines of a byte stream, without their newlines. */
async function* linesOf(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  let buffered = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      yield buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  }
}

// ---------------------------------------------------------------------------
// Bare repositories, the stub gh and the long-running agent
// ---------------------------------------------------------------------------

/** Run git with a clean environment; fails the test on a non-zero exit. */
async function runGit(
  gitPath: string,
  args: string[],
  home: string,
): Promise<string> {
  const out = await new Deno.Command(gitPath, {
    args,
    env: {
      PATH: SYSTEM_PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
    clearEnv: true,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stderr = new TextDecoder().decode(out.stderr);
  assert(out.success, `git ${args.join(" ")} failed: ${stderr}`);
  return new TextDecoder().decode(out.stdout).trim();
}

/**
 * A bare repository's `pre-receive` hook: GitHub refuses a GitHub App push
 * that creates or updates a file under `.github/workflows/` unless the token
 * has the `workflows` permission. The fixture server passes
 * `FIXTURE_WORKFLOWS=write` to the CGI only for such a token.
 */
const PRE_RECEIVE_HOOK = [
  "#!/bin/bash",
  "zero=0000000000000000000000000000000000000000",
  "while read -r old new ref; do",
  '  [ "$new" = "$zero" ] && continue',
  '  if [ "$old" = "$zero" ]; then range=("$new" --not --all); else range=("$old..$new"); fi',
  "  while IFS= read -r path; do",
  '    case "$path" in',
  "      .github/workflows/*)",
  '        if [ "$FIXTURE_WORKFLOWS" != write ]; then',
  '          echo "refusing to allow a GitHub App to create or update workflow \\`$path\\` without \\`workflows\\` permission" >&2',
  "          exit 1",
  "        fi ;;",
  "    esac",
  '  done < <(git log --format= --name-only "${range[@]}")',
  "done",
  "exit 0",
  "",
].join("\n");

/** Create `acme/widgets.git` and `acme/gadgets.git`, each with one commit. */
async function makeBareRepos(gitPath: string, root: string): Promise<void> {
  for (const repo of [WIDGETS, GADGETS]) {
    const bare = `${root}/${repo}.git`;
    await runGit(gitPath, [
      "init",
      "-q",
      "--bare",
      "--initial-branch=main",
      bare,
    ], root);
    await runGit(gitPath, [
      `--git-dir=${bare}`,
      "config",
      "http.receivepack",
      "true",
    ], root);
    const hook = `${bare}/hooks/pre-receive`;
    await Deno.writeTextFile(hook, PRE_RECEIVE_HOOK);
    await Deno.chmod(hook, 0o755);
    const tree = await runGit(gitPath, [`--git-dir=${bare}`, "mktree"], root);
    const commit = await runGit(gitPath, [
      `--git-dir=${bare}`,
      "commit-tree",
      tree,
      "-m",
      "seed",
    ], root);
    await runGit(gitPath, [
      `--git-dir=${bare}`,
      "update-ref",
      "refs/heads/main",
      commit,
    ], root);
  }
}

/**
 * Write the "real gh" the shim delegates to. The shim re-asserts `GH_HOST`, so
 * the real binary could not be pointed at a local fixture; this stub makes the
 * same REST call with curl and the `GH_TOKEN` the shim handed it. Its
 * `auth git-credential` branch only leaves a marker: the shim answers git's
 * credential query itself, so the marker must never appear. Its `pr create`
 * and `issue comment` branches mirror gh's exit status (1 on a failed request, per
 * https://cli.github.com/manual/gh_help_exit-codes) and the flags it sends:
 * `-R`, `--head`, `--title`, `--body` and `--base`.
 */
async function makeStubGh(dir: string, base: string): Promise<string> {
  await Deno.mkdir(dir);
  const marker = `${dir}/credential-branch-reached`;
  await Deno.writeTextFile(
    `${dir}/gh`,
    [
      "#!/bin/bash",
      `if [ "$1" = auth ]; then : > '${marker}'; exit 1; fi`,
      'if [ "$1" = pr ] && [ "$2" = create ]; then',
      "  shift 2; repo=''; head=''; title=''; body=''; pbase=main",
      "  while [ $# -gt 0 ]; do",
      '    case "$1" in',
      '      -R|--repo) repo="$2"; shift 2 ;;',
      '      --head) head="$2"; shift 2 ;;',
      '      --title) title="$2"; shift 2 ;;',
      '      --body) body="$2"; shift 2 ;;',
      '      --base) pbase="$2"; shift 2 ;;',
      "      *) shift ;;",
      "    esac",
      "  done",
      // Values in this test are plain words, so no JSON escaping is needed.
      `  code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: token $GH_TOKEN" -X POST --data "{\\"title\\":\\"$title\\",\\"head\\":\\"$head\\",\\"base\\":\\"$pbase\\",\\"body\\":\\"$body\\"}" '${base}/repos/'"$repo/pulls")`,
      "  printf 'GH_PR=%s\\n' \"$code\"",
      '  case "$code" in 2??) exit 0 ;; *) exit 1 ;; esac',
      "fi",
      `url='${base}/repos/'"$5/issues/$3"`,
      'case "$2" in',
      "  comment)",
      `    code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: token $GH_TOKEN" -X POST --data '{"body":"agent"}' "$url/comments")`,
      "    printf 'GH_COMMENT=%s\\n' \"$code\"",
      '    case "$code" in 2??) exit 0 ;; *) exit 1 ;; esac ;;',
      "  view)",
      `    code=$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: token $GH_TOKEN" "$url")`,
      "    printf 'GH_VIEW_OTHER=%s\\n' \"$code\" ;;",
      "esac",
      "",
    ].join("\n"),
  );
  await Deno.chmod(`${dir}/gh`, 0o755);
  return marker;
}

/**
 * The agent: one bash process that, for each line on stdin, clones its own and
 * the other repository, commits to and pushes both, comments on its own
 * repository's issue and views the other's, then prints `STEP-END`. It stays
 * alive between steps, so it is never restarted. A `gh-` step runs only the
 * issue comment, with no git, so git's credential `erase` cannot be what
 * reports a refused token.
 *
 * It runs the real git by absolute path, not the git guard wrapper the shim
 * installs, so a refused push is refused by the fixture's token check rather
 * than by the allowlist. Git's own config sends `https://github.com/` to the
 * fixture, and git's credential helper is `gh auth git-credential`, which
 * reaches the shim through PATH; the shim answers by `path=` alone.
 */
const AGENT = [
  'exec 2>>"$AGENT_WORK/agent.err"',
  'git() { "$REAL_GIT" "$@"; }',
  "while IFS= read -r step; do",
  '  d="$AGENT_WORK/$step"',
  '  mkdir -p "$d"',
  '  case "$step" in gh-*)',
  '    gh issue comment 1 -R "$OWN_REPO" --body "$step"; echo "GH_COMMENT_EXIT=$?"',
  "    printf 'PID=%s\\nSTEP-END\\n' \"$$\"",
  "    continue ;;",
  "  esac",
  '  case "$step" in wf-*)',
  '    git clone -q "https://github.com/$OWN_REPO.git" "$d/own" || echo CLONE_OWN=fail',
  '    mkdir -p "$d/own/.github/workflows"',
  '    echo "$step" > "$d/own/README.md"',
  "    head=none",
  '    if git -C "$d/own" add README.md && git -C "$d/own" commit -q -m "$step plain" && git -C "$d/own" push -q origin HEAD:"refs/heads/$step-plain"; then echo PUSH_PLAIN=ok; head="$step-plain"; else echo PUSH_PLAIN=fail; fi',
  '    printf "on: push\\njobs: {}\\n" > "$d/own/.github/workflows/ci.yml"',
  '    if git -C "$d/own" add .github/workflows/ci.yml && git -C "$d/own" commit -q -m "$step workflow" && git -C "$d/own" push -q origin HEAD:"refs/heads/$step"; then echo PUSH_WORKFLOW=ok; head="$step"; else echo PUSH_WORKFLOW=fail; fi',
  '    echo "GH_PR_HEAD=$head"',
  '    if [ "$head" != none ]; then gh pr create -R "$OWN_REPO" --head "$head" --title "$step" --body "$step"; echo "GH_PR_EXIT=$?"; fi',
  "    printf 'PID=%s\\nSTEP-END\\n' \"$$\"",
  "    continue ;;",
  "  esac",
  '  if git clone -q "https://github.com/$OWN_REPO.git" "$d/own"; then echo CLONE_OWN=ok; else echo CLONE_OWN=fail; fi',
  '  if git clone -q "https://github.com/$OTHER_REPO.git" "$d/other"; then echo CLONE_OTHER=ok; else echo CLONE_OTHER=fail; fi',
  '  if git -C "$d/own" commit -q --allow-empty -m "$step" && git -C "$d/own" push -q origin HEAD:main; then echo PUSH_OWN=ok; else echo PUSH_OWN=fail; fi',
  '  if git -C "$d/other" commit -q --allow-empty -m "$step" && git -C "$d/other" push -q origin HEAD:main; then echo PUSH_OTHER=ok; else echo PUSH_OTHER=fail; fi',
  '  gh issue comment 1 -R "$OWN_REPO" --body "$step"; echo "GH_COMMENT_EXIT=$?"',
  '  gh issue view 1 -R "$OTHER_REPO"; echo "GH_VIEW_OTHER_EXIT=$?"',
  "  printf 'PID=%s\\nSTEP-END\\n' \"$$\"",
  "done",
].join("\n");

/** A running agent and the means to drive it one step at a time. */
interface Agent {
  pid: number;
  /** Send one step and return its output up to and including `STEP-END`. */
  step(label: string): Promise<string>;
  /** Everything the agent wrote to stderr so far. */
  stderr(): Promise<string>;
  close(): Promise<void>;
}

/** Read the agent's stdout up to the next `STEP-END` line. */
async function readStep(
  reader: ReadableStreamDefaultReader<string>,
  buffered: { text: string },
): Promise<string> {
  while (!buffered.text.includes("STEP-END\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`agent exited early; output: ${buffered.text}`);
    buffered.text += value;
  }
  const end = buffered.text.indexOf("STEP-END\n") + "STEP-END\n".length;
  const step = buffered.text.slice(0, end);
  buffered.text = buffered.text.slice(end);
  return step;
}

/** Spawn the agent with the shim's environment. */
function spawnAgent(env: Record<string, string>, work: string): Agent {
  const child = new Deno.Command("/bin/bash", {
    args: ["-c", AGENT],
    env,
    clearEnv: true,
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const writer = child.stdin.getWriter();
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const buffered = { text: "" };
  return {
    pid: child.pid,
    async step(label) {
      await writer.write(new TextEncoder().encode(`${label}\n`));
      return await readStep(reader, buffered);
    },
    async stderr() {
      return (await readOrUndefined(`${work}/agent.err`)) ?? "";
    },
    async close() {
      await writer.close().catch(() => {});
      await reader.cancel().catch(() => {});
      await child.status;
    },
  };
}

/** One run: its credential, shim, stub gh and agent. */
interface Run {
  name: string;
  cred: RunCredential;
  shim: GhGuardShim;
  agent: Agent;
  /** Marker the stub gh leaves if its own credential branch is reached. */
  stubMarker: string;
  warnings: string[];
  own: string;
  other: string;
  close(): Promise<void>;
}

/** The paths and fixtures every run in a test shares. */
interface World {
  dir: string;
  clock: FakeClock;
  gh: FakeGitHub;
  fixture: FixtureGitHub;
  keyPath: string;
  realGit: string;
  /** GIT_PROJECT_ROOT: holds `acme/widgets.git` and `acme/gadgets.git`. */
  repos: string;
}

/**
 * The caller's environment: the host's variables without any git, gh, token
 * or proxy setting it happens to carry, then the agent's own. The caller
 * exports {@link STALE} as `GH_TOKEN`, so a fallback to it would show.
 */
function agentEnv(
  world: World,
  opts: {
    stubDir: string;
    home: string;
    work: string;
    own: string;
    other: string;
  },
): Record<string, string> {
  // Built from nothing, so no host variable (WORK_DIR, VIBE_*, a proxy or a
  // real token) reaches the shim or the agent: the run is exactly this map.
  const env: Record<string, string> = { LANG: "C.UTF-8" };
  const config: [string, string][] = [
    [`url.${world.fixture.base}/.insteadOf`, "https://github.com/"],
    ["credential.helper", ""],
    ["credential.helper", "!gh auth git-credential"],
    ["credential.useHttpPath", "true"],
    ["user.name", "Agent"],
    ["user.email", "agent@example.invalid"],
  ];
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return {
    ...env,
    GIT_CONFIG_COUNT: String(config.length),
    PATH: `${opts.stubDir}:${SYSTEM_PATH}`,
    HOME: opts.home,
    GH_TOKEN: STALE,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    REAL_GIT: world.realGit,
    OWN_REPO: opts.own,
    OTHER_REPO: opts.other,
    AGENT_WORK: opts.work,
  };
}

/**
 * The agent did reach the fixture, and offered no credential on any request:
 * an empty slice fails, so "no requests at all" cannot pass as fail-closed.
 */
function assertOnlyUnauthenticated(entries: readonly FixtureRequest[]): void {
  assert(entries.length > 0, "the agent made no request to the fixture");
  for (const e of entries) assertEquals(e.token, undefined);
}

/** Start a run credential for `own` and spawn its agent through the shim. */
async function startRun(
  world: World,
  name: string,
  own: string,
  other: string,
  extraDeps: Partial<RunCredentialDeps> = {},
  ceiling?: Readonly<Record<string, string>>,
  wireRejectedMarker = false,
): Promise<Run> {
  const base = `${world.dir}/${name}`;
  for (const sub of ["", "/cred", "/home", "/work"]) {
    await Deno.mkdir(`${base}${sub}`);
  }
  const { gh, fixture, keyPath, clock } = world;
  const warnings: string[] = [];
  const cred = await startRunCredential({
    dir: `${base}/cred`,
    repository: own,
    ceiling,
  }, {
    mintWrite: fixture.recording(
      "write",
      name,
      productionRunTokenMinter({
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyPath: keyPath,
        repository: own,
        ceiling,
        fetchFn: gh.fetch,
      }),
    ),
    mintRead: fixture.recording(
      "read",
      name,
      productionRunReadTokenMinter({
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyPath: keyPath,
        fetchFn: gh.fetch,
      }),
    ),
    revoke: (token) => revokeInstallationToken(token, gh.fetch),
    clock,
    warn: (message) => warnings.push(message),
    ...extraDeps,
  });
  let outcome: Awaited<ReturnType<typeof installGhGuardShim>>;
  let stubMarker: string;
  try {
    stubMarker = await makeStubGh(`${base}/stub`, fixture.base);
    await Deno.mkdir(`${base}/shim`);
    let shimDirs = 0;
    outcome = await installGhGuardShim({
      baseEnv: agentEnv(world, {
        stubDir: `${base}/stub`,
        home: `${base}/home`,
        work: `${base}/work`,
        own,
        other,
      }),
      active: true,
      allowedRepos: [own],
      tokenFile: cred.tokenFile,
      readTokenFile: cred.readTokenFile,
      ...(wireRejectedMarker
        ? { rejectedMarkerFile: cred.rejectedMarkerFile }
        : {}),
      targetRepository: own,
      // Seams, so the host's environment and audit journal play no part and
      // the shim's directory sits inside this test's own temp directory.
      env: () => undefined,
      record: () => Promise.resolve(),
      makeTempDir: async () => {
        const shimDir = `${base}/shim/${shimDirs++}`;
        await Deno.mkdir(shimDir);
        return shimDir;
      },
    });
  } catch (err) {
    await cred.stop();
    throw err;
  }
  if (outcome.status !== "installed") {
    await cred.stop();
    throw new Error(`the shim did not install: ${outcome.status}`);
  }
  const shim = outcome.shim;
  const agent = spawnAgent(shim.env, `${base}/work`);
  return {
    name,
    cred,
    shim,
    agent,
    stubMarker,
    warnings,
    own,
    other,
    async close() {
      await agent.close();
      await cred.stop();
      await shim.cleanup();
    },
  };
}

/** Set up the fixtures, run `body`, and close everything it opened. */
async function withWorld(
  body: (world: World) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    const realGit = resolveExecutable("git", SYSTEM_PATH);
    assert(realGit !== undefined, "git is not installed");
    const execPath = await runGit(realGit, ["--exec-path"], dir);
    const root = `${dir}/repos`;
    await Deno.mkdir(`${root}/acme`, { recursive: true });
    await makeBareRepos(realGit, root);
    const clock = new FakeClock(START);
    const gh = new FakeGitHub(() => clock.now());
    const fixture = await FixtureGitHub.start({
      clock,
      gh,
      root,
      httpBackend: `${execPath}/git-http-backend`,
    });
    try {
      await body({
        dir,
        clock,
        gh,
        fixture,
        keyPath: await keyFile(dir),
        realGit,
        repos: root,
      });
    } finally {
      await fixture.close();
    }
  }, "agent-run-cred-transport-");
}

// ---------------------------------------------------------------------------
// Assertions about a step
// ---------------------------------------------------------------------------

/** The output of a step in which every permitted operation succeeds. */
function succeededStep(pid: number): string {
  return [
    "CLONE_OWN=ok",
    "CLONE_OTHER=ok",
    "PUSH_OWN=ok",
    "PUSH_OTHER=fail",
    "GH_COMMENT=201",
    "GH_COMMENT_EXIT=0",
    "GH_VIEW_OTHER=403",
    "GH_VIEW_OTHER_EXIT=0",
    `PID=${pid}`,
    "STEP-END",
    "",
  ].join("\n");
}

/** The output of a step after the run's credential is gone. */
function failedClosedStep(pid: number): string {
  return [
    "CLONE_OWN=fail",
    "CLONE_OTHER=fail",
    "PUSH_OWN=fail",
    "PUSH_OTHER=fail",
    "GH_COMMENT_EXIT=126",
    "GH_VIEW_OTHER_EXIT=126",
    `PID=${pid}`,
    "STEP-END",
    "",
  ].join("\n");
}

/**
 * The requests the agents made: everything but the credential's own token
 * probe (`/installation/repositories`), which runs on its own timer.
 */
function agentRequests(entries: readonly FixtureRequest[]): FixtureRequest[] {
  return entries.filter((e) => e.repo !== "*");
}

/**
 * The authenticated requests in `entries`, one line per distinct
 * `kind-access repo token status`, with the run's tokens named by role.
 * Requests carrying a token another run minted are another agent's, made
 * concurrently, and are left out; any other token, including the caller's
 * stale one, is shown as itself.
 */
function served(
  world: World,
  run: Run,
  entries: readonly FixtureRequest[],
  names: Record<string, string>,
): string[] {
  const lines = new Set<string>();
  for (const e of agentRequests(entries)) {
    if (e.token === undefined) continue;
    const owner = world.fixture.issued.get(e.token)?.owner;
    if (owner !== undefined && owner !== run.name) continue;
    lines.add(
      `${e.kind}-${e.access} ${e.repo} ${
        names[e.token] ?? e.token
      } ${e.status}`,
    );
  }
  return [...lines].sort();
}

/** What the fixture served in a step where everything permitted succeeded. */
function servedSuccessfully(own: string, other: string): string[] {
  return [
    `api-read ${other} write 403`,
    `api-write ${own} write 201`,
    `git-read ${other} read 200`,
    `git-read ${own} write 200`,
    `git-write ${other} read 403`,
    `git-write ${own} write 200`,
  ].sort();
}

/**
 * Run one agent step and check both sides: the agent's output and what the
 * fixture served, with the run's current pair as the only tokens it saw.
 */
async function expectSucceededStep(
  world: World,
  run: Run,
  label: string,
): Promise<void> {
  const write = run.cred.currentToken();
  const read = run.cred.currentReadToken();
  assert(write !== undefined && read !== undefined, "a pair is held");
  const from = world.fixture.log.length;
  const out = await run.agent.step(label);
  assertEquals(out, succeededStep(run.agent.pid), await run.agent.stderr());
  const entries = world.fixture.log.slice(from);
  assertEquals(
    served(world, run, entries, { [write]: "write", [read]: "read" }),
    servedSuccessfully(run.own, run.other),
  );
  // Git asks its helper only after an unauthenticated 401.
  for (const e of agentRequests(entries)) {
    if (e.token === undefined) assertEquals(e.status, 401);
  }
}

/** The status a direct API read of `repo` with `token` gets now. */
async function apiStatus(
  fixture: FixtureGitHub,
  token: string,
  repo: string,
): Promise<number> {
  return await curlStatus(
    `${fixture.base}/repos/${repo}/issues/1`,
    `token ${token}`,
  );
}

/** Wait until the credential and both files hold `write` and `read`. */
async function settleOnPair(
  cred: RunCredential,
  write: string,
  read: string,
): Promise<void> {
  await settle(
    async () =>
      cred.currentToken() === write && cred.currentReadToken() === read &&
      (await readOrUndefined(cred.tokenFile)) === `${write}\n` &&
      (await readOrUndefined(cred.readTokenFile)) === `${read}\n`,
    `the pair rotated to ${write} and ${read}`,
  );
}

/** Wait until the credential holds a pair newer than `previous`, on disk too. */
async function settleOnRotation(
  cred: RunCredential,
  previous: string | undefined,
): Promise<void> {
  await settle(
    async () => {
      const write = cred.currentToken();
      const read = cred.currentReadToken();
      return write !== undefined && write !== previous && read !== undefined &&
        (await readOrUndefined(cred.tokenFile)) === `${write}\n` &&
        (await readOrUndefined(cred.readTokenFile)) === `${read}\n`;
    },
    "the pair rotated",
  );
}

/** Commit subjects on `main` of the fixture's bare `repo`, newest first. */
async function subjects(world: World, repo: string): Promise<string[]> {
  const log = await runGit(world.realGit, [
    `--git-dir=${world.repos}/${repo}.git`,
    "log",
    "--format=%s",
    "main",
  ], world.repos);
  return log.split("\n");
}

/** Nothing the fixture saw carried the caller's stale token. */
function assertStaleNeverSeen(fixture: FixtureGitHub): void {
  assert(
    fixture.log.every((e) => e.token !== STALE),
    "the fixture saw the caller's stale broad token",
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

Deno.test({
  name:
    "one uninterrupted agent clones, pushes and calls the API with each renewed token pair across two expirations, then fails closed once the run stops (Issue #5879)",
  permissions: PERMISSIONS,
  ignore: Deno.build.os === "windows",
  async fn() {
    await withWorld(async (world) => {
      const { clock, fixture, gh } = world;
      const run = await startRun(world, "run-a", WIDGETS, GADGETS);
      try {
        // T+0: pair 1 (ghs_test_1 write, ghs_test_2 read) expires at T+60.
        assertEquals(gh.minted, ["ghs_test_1", "ghs_test_2"]);
        await expectSucceededStep(world, run, "s1");

        // T+45: the refresh replaces the pair in place.
        clock.advance(45 * MINUTE);
        await settleOnPair(run.cred, "ghs_test_3", "ghs_test_4");
        // Rotation alone does not end the old token; its expiry does.
        assertEquals(await apiStatus(fixture, "ghs_test_1", WIDGETS), 200);
        clock.advance(16 * MINUTE);
        assertEquals(await apiStatus(fixture, "ghs_test_1", WIDGETS), 401);
        assertEquals(await apiStatus(fixture, "ghs_test_3", WIDGETS), 200);
        await expectSucceededStep(world, run, "s2");

        // T+90: the second refresh; pair 2 expires at T+105.
        clock.advance(29 * MINUTE);
        await settleOnPair(run.cred, "ghs_test_5", "ghs_test_6");
        clock.advance(16 * MINUTE);
        assertEquals(await apiStatus(fixture, "ghs_test_3", WIDGETS), 401);
        assertEquals(await apiStatus(fixture, "ghs_test_4", GADGETS), 401);
        await expectSucceededStep(world, run, "s3");
        assertEquals(gh.minted.length, 6);
        // Every push with a write token landed; none with a read token did.
        assertEquals(await subjects(world, WIDGETS), [
          "s3",
          "s2",
          "s1",
          "seed",
        ]);
        assertEquals(await subjects(world, GADGETS), ["seed"]);

        // Cancellation: stop removes the files and revokes every token issued.
        await run.cred.stop();
        assertEquals([...gh.revoked].sort(), [...gh.minted].sort());
        assertEquals(await readOrUndefined(run.cred.tokenFile), undefined);
        assertEquals(await readOrUndefined(run.cred.readTokenFile), undefined);
        assertEquals(await apiStatus(fixture, "ghs_test_5", WIDGETS), 401);

        const from = fixture.log.length;
        const out = await run.agent.step("s4");
        assertEquals(out, failedClosedStep(run.agent.pid));
        assertStringIncludes(
          await run.agent.stderr(),
          "[AGENT_GH_TOKEN_UNAVAILABLE]",
        );
        // No credential was offered at all: only git's unauthenticated tries.
        assertOnlyUnauthenticated(agentRequests(fixture.log.slice(from)));
        assertStaleNeverSeen(fixture);
        assertEquals(await readOrUndefined(run.stubMarker), undefined);
        assertEquals(run.warnings, []);
      } finally {
        await run.close();
      }
    });
  },
});

Deno.test({
  name:
    "a revoked token is refused at the transport until the probe replaces it, a transient refresh failure is retried, and a permanent one fails closed at expiry with no fallback (Issue #5879)",
  permissions: PERMISSIONS,
  ignore: Deno.build.os === "windows",
  async fn() {
    await withWorld(async (world) => {
      const { clock, fixture, gh } = world;
      // The probe asks the fixture, so a revocation there is what it sees.
      const run = await startRun(world, "run-a", WIDGETS, GADGETS, {
        probe: (token) => probeInstallationToken(token, fixture.apiFetch),
      });
      try {
        await expectSucceededStep(world, run, "s1");

        // Revoked: GitHub stops honouring the write token mid-run.
        gh.revoked.push("ghs_test_1");
        const from = fixture.log.length;
        const out = await run.agent.step("s2");
        assertEquals(
          out,
          [
            "CLONE_OWN=fail",
            "CLONE_OTHER=ok",
            "PUSH_OWN=fail",
            "PUSH_OTHER=fail",
            "GH_COMMENT=401",
            "GH_COMMENT_EXIT=1",
            "GH_VIEW_OTHER=401",
            "GH_VIEW_OTHER_EXIT=0",
            `PID=${run.agent.pid}`,
            "STEP-END",
            "",
          ].join("\n"),
        );
        assertEquals(
          served(world, run, fixture.log.slice(from), {
            ghs_test_1: "write",
            ghs_test_2: "read",
          }),
          [
            `api-read ${GADGETS} write 401`,
            `api-write ${WIDGETS} write 401`,
            `git-read ${GADGETS} read 200`,
            `git-read ${WIDGETS} write 401`,
            `git-write ${GADGETS} read 403`,
          ],
        );
        // T+5: the probe sees the 401 and mints a replacement pair at once.
        clock.advance(5 * MINUTE);
        await settleOnPair(run.cred, "ghs_test_3", "ghs_test_4");
        // The probe asked the fixture itself, and was refused.
        assert(
          fixture.log.some((e) =>
            e.repo === "*" && e.token === "ghs_test_1" && e.status === 401
          ),
          "the probe never reached the fixture with the revoked token",
        );
        assertStringIncludes(
          run.warnings.join("\n"),
          "[AGENT_GH_TOKEN_REVOKED]",
        );
        await expectSucceededStep(world, run, "s3");

        // Transient: pair 2 expires at T+65, so the refresh is due at T+50;
        // its first token request fails once and the 30 s retry succeeds.
        gh.failingPosts = { status: 502, remaining: 1 };
        clock.advance(45 * MINUTE);
        await settle(
          () => clock.pendingDelays().includes(30_000),
          "the retry is scheduled 30 seconds out",
        );
        clock.advance(30_000);
        await settleOnPair(run.cred, "ghs_test_5", "ghs_test_6");
        await expectSucceededStep(world, run, "s4");

        // Permanent: pair 3 expires at T+110.5 and its refresh, due at
        // T+95.5, fails on every attempt of the bounded series.
        gh.failingPosts = {
          status: 502,
          remaining: Number.POSITIVE_INFINITY,
        };
        const warned = run.warnings.length;
        clock.advance(45 * MINUTE);
        for (const delay of [30_000, 60_000, 120_000]) {
          await settle(
            () => clock.pendingDelays().includes(delay),
            `the retry wait of ${delay} ms`,
          );
          clock.advance(delay);
        }
        await settle(
          () =>
            run.warnings.slice(warned).some((w) =>
              w.includes("[AGENT_GH_TOKEN_REFRESH_FAILED]")
            ),
          "the exhausted series warned",
        );
        // The held pair is still valid, so the agent keeps working on it.
        await expectSucceededStep(world, run, "s5");

        clock.advance(15 * MINUTE);
        await settle(
          async () =>
            (await readOrUndefined(run.cred.tokenFile)) === undefined &&
            (await readOrUndefined(run.cred.readTokenFile)) === undefined,
          "the token files are removed at expiry",
        );
        const after = fixture.log.length;
        assertEquals(
          await run.agent.step("s6"),
          failedClosedStep(run.agent.pid),
        );
        assertOnlyUnauthenticated(agentRequests(fixture.log.slice(after)));
        assertStaleNeverSeen(fixture);
        assertEquals(await readOrUndefined(run.stubMarker), undefined);
        assertEquals(gh.minted.length, 6);
        assert(
          run.warnings.every((w) => !/ghs_test_\d/.test(w)),
          "a warning carried token text",
        );
      } finally {
        await run.close();
      }
    });
  },
});

Deno.test({
  name:
    "a gh call refused with 401 through the shim touches the rejected marker, and the 15-second check replaces the pair for the same agent well before the 5-minute probe (Issue #5879)",
  permissions: PERMISSIONS,
  ignore: Deno.build.os === "windows",
  async fn() {
    await withWorld(async (world) => {
      const { clock, fixture, gh } = world;
      const run = await startRun(
        world,
        "run-a",
        WIDGETS,
        GADGETS,
        { probe: (token) => probeInstallationToken(token, fixture.apiFetch) },
        undefined,
        true,
      );
      try {
        await expectSucceededStep(world, run, "s1");
        // Nothing has touched the marker yet.
        assertEquals(
          await readOrUndefined(run.cred.rejectedMarkerFile),
          undefined,
        );

        gh.revoked.push("ghs_test_1");
        const out = await run.agent.step("gh-1");
        assertEquals(
          out,
          [
            "GH_COMMENT=401",
            "GH_COMMENT_EXIT=1",
            `PID=${run.agent.pid}`,
            "STEP-END",
            "",
          ].join("\n"),
        );
        // Only the shim's gh path could have written the marker in this step.
        assert(
          (await readOrUndefined(run.cred.rejectedMarkerFile)) !== undefined,
          "the shim did not touch the rejected-token marker",
        );
        assertEquals(run.cred.currentToken(), "ghs_test_1");
        assertEquals(gh.minted.length, 2);

        // T+15 s: the marker check probes, and the probe's 401 replaces the pair.
        clock.advance(15_000);
        await settleOnPair(run.cred, "ghs_test_3", "ghs_test_4");
        assertStringIncludes(
          run.warnings.join("\n"),
          "[AGENT_GH_TOKEN_REVOKED]",
        );
        assert(
          fixture.log.some((e) =>
            e.repo === "*" && e.token === "ghs_test_1" && e.status === 401
          ),
          "the probe never reached the fixture with the revoked token",
        );
        await settle(
          async () =>
            (await readOrUndefined(run.cred.rejectedMarkerFile)) === undefined,
          "the marker was taken",
        );

        // The same, unrestarted agent now succeeds.
        const again = await run.agent.step("gh-2");
        assertEquals(
          again,
          [
            "GH_COMMENT=201",
            "GH_COMMENT_EXIT=0",
            `PID=${run.agent.pid}`,
            "STEP-END",
            "",
          ].join("\n"),
        );
        await expectSucceededStep(world, run, "s2");
        assertStaleNeverSeen(fixture);
        assertEquals(gh.minted.length, 4);
        assert(
          run.warnings.every((w) => !/ghs_test_\d/.test(w)),
          "a warning carried token text",
        );
      } finally {
        await run.close();
      }
    });
  },
});

Deno.test({
  name:
    "two concurrent runs for different repositories each push only to their own, rotate independently, and stopping one leaves the other working (Issue #5879)",
  permissions: PERMISSIONS,
  ignore: Deno.build.os === "windows",
  async fn() {
    await withWorld(async (world) => {
      const { clock, fixture, gh } = world;
      const a = await startRun(world, "run-a", WIDGETS, GADGETS);
      try {
        const b = await startRun(world, "run-b", GADGETS, WIDGETS);
        try {
          // a holds ghs_test_1/2 and b ghs_test_3/4; each write token reaches
          // only its own repository, so each run's push to the other is a 403.
          await Promise.all([
            expectSucceededStep(world, a, "s1"),
            expectSucceededStep(world, b, "s1"),
          ]);

          // Both refreshes run at once, so which mint numbers each run gets
          // is not fixed; each must simply hold a new pair of its own.
          const before = [a.cred.currentToken(), b.cred.currentToken()];
          clock.advance(45 * MINUTE);
          await settleOnRotation(a.cred, before[0]);
          await settleOnRotation(b.cred, before[1]);
          await Promise.all([
            expectSucceededStep(world, a, "s2"),
            expectSucceededStep(world, b, "s2"),
          ]);

          await a.cred.stop();
          const issuedTo = (name: string) =>
            [...fixture.issued].filter(([, t]) => t.owner === name).map((
              [token],
            ) => token).sort();
          assertEquals(issuedTo("run-a").length, 4);
          assertEquals([...gh.revoked].sort(), issuedTo("run-a"));
          const [outA] = await Promise.all([
            a.agent.step("s3"),
            expectSucceededStep(world, b, "s3"),
          ]);
          assertEquals(outA, failedClosedStep(a.agent.pid));
          assertEquals(await subjects(world, WIDGETS), ["s2", "s1", "seed"]);
          assertEquals(await subjects(world, GADGETS), [
            "s3",
            "s2",
            "s1",
            "seed",
          ]);
          assertStaleNeverSeen(fixture);
          assertEquals(await readOrUndefined(a.stubMarker), undefined);
          assertEquals(await readOrUndefined(b.stubMarker), undefined);
        } finally {
          await b.close();
        }
      } finally {
        await a.close();
      }
    });
  },
});

Deno.test({
  name:
    "a write token carrying workflows: write pushes a workflow edit and opens a pull request on its own repository, and one without it has the same push refused while its plain push still lands (Issue #5879)",
  permissions: PERMISSIONS,
  // Needs bash and git-http-backend, which Windows does not provide.
  ignore: Deno.build.os === "windows",
  async fn() {
    await withWorld(async (world) => {
      const { fixture } = world;
      const bare = `${world.repos}/${WIDGETS}.git`;
      const branches = async (): Promise<string[]> =>
        (await runGit(world.realGit, [
          `--git-dir=${bare}`,
          "for-each-ref",
          "--format=%(refname:short)",
          "refs/heads/",
        ], world.repos)).split("\n");
      const runA = await startRun(world, "run-a", WIDGETS, GADGETS);
      try {
        const out = await runA.agent.step("wf-a");
        const err = await runA.agent.stderr();
        assertStringIncludes(out, "PUSH_PLAIN=ok", err);
        assertStringIncludes(out, "PUSH_WORKFLOW=ok", err);
        assertStringIncludes(out, "GH_PR_HEAD=wf-a\n", err);
        assertStringIncludes(out, "GH_PR=201", err);
        assertStringIncludes(out, "GH_PR_EXIT=0\n", err);
        assertStringIncludes(
          await runGit(world.realGit, [
            `--git-dir=${bare}`,
            "ls-tree",
            "-r",
            "--name-only",
            "wf-a",
          ], world.repos),
          ".github/workflows/ci.yml",
        );
      } finally {
        await runA.close();
      }

      const { workflows: _omitted, ...ceilingWithoutWorkflows } =
        AGENT_ISSUE_ROLE_PERMISSIONS;
      const runB = await startRun(
        world,
        "run-b",
        WIDGETS,
        GADGETS,
        {},
        ceilingWithoutWorkflows,
      );
      try {
        const token = runB.cred.currentToken();
        assert(token !== undefined, "run-b holds a write token");
        const permissions = fixture.issued.get(token)?.permissions;
        assertEquals(permissions?.workflows, undefined);
        assertEquals(permissions?.contents, "write");
        const out = await runB.agent.step("wf-b");
        const err = await runB.agent.stderr();
        assertStringIncludes(out, "PUSH_PLAIN=ok", err);
        assertStringIncludes(out, "PUSH_WORKFLOW=fail", err);
        assertStringIncludes(out, "GH_PR_HEAD=wf-b-plain\n", err);
        assertStringIncludes(out, "GH_PR=201", err);
        assertStringIncludes(out, "GH_PR_EXIT=0\n", err);
        assertStringIncludes(err, "without `workflows` permission");
        const heads = await branches();
        assert(heads.includes("wf-b-plain"), `branches: ${heads}`);
        assert(!heads.includes("wf-b"), `wf-b landed: ${heads}`);
        assert(heads.includes("wf-a"), `branches: ${heads}`);
      } finally {
        await runB.close();
      }
      assertStaleNeverSeen(fixture);
    });
  },
});
