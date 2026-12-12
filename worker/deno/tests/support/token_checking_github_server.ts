/**
 * A local GitHub for the run credential transport suite (Issue #5879).
 *
 * `deno task test:unit` grants no `--allow-net`, so
 * worker/deno/tests/agent_run_credential_transport_5879_test.ts runs this
 * script in a child process granted `--allow-net=127.0.0.1` and
 * `--allow-run=<git-http-backend>` only. It serves git smart HTTP for the bare
 * repositories under `<project-root>` through the real `git http-backend`, and
 * three REST routes: `/repos/<owner>/<repo>/issues/<n>` (read) with its
 * `/comments` (write, `POST`), `POST /repos/<owner>/<repo>/pulls` (write), and
 * `/installation/repositories` (the token probe).
 *
 * It decides nothing about tokens itself. The parent holds the fake clock and
 * the record of what was minted and revoked, so for every request this child
 * asks it, and answers with the status the parent sends back:
 *
 * - stdout, first line: `{"port":<n>}` once listening;
 * - stdout, per request: `{"id":<n>,"kind":"git"|"api","access":"read"|"write",
 *   "repo":"<owner/repo>"|"*","token":<string|null>}`;
 * - stdin, per request: `{"id":<n>,"status":200|401|403,"workflows":<boolean>}`
 *   (`workflows` optional, absent meaning false): whether the token carries the
 *   `workflows: write` permission. A granted git request runs the CGI with
 *   `FIXTURE_WORKFLOWS=write` or `none` accordingly, which a bare repository's
 *   `pre-receive` hook reads to refuse a push touching `.github/workflows/`.
 *
 * A 401 carries `WWW-Authenticate: Basic realm="fixture"`, so git asks its
 * credential helper. A granted git request runs the CGI; a granted API write
 * answers 201. Closing stdin shuts the server down.
 *
 * Usage: deno run --no-config --no-lock --allow-net=127.0.0.1 \
 *   --allow-run=<git-http-backend> <this file> <project-root> <git-http-backend>
 *
 * Imports nothing; nothing is fetched from a remote registry.
 *
 * Uses Australian English throughout (behaviour, authorisation, etc.).
 */

const [projectRoot, httpBackend] = Deno.args;
if (projectRoot === undefined || httpBackend === undefined) {
  console.error("usage: <project-root> <git-http-backend>");
  Deno.exit(2);
}

const encoder = new TextEncoder();
interface Answer {
  status: number;
  workflows: boolean;
}
const pending = new Map<number, (answer: Answer) => void>();
let nextId = 1;

/** Write one JSON line to the parent. */
async function tell(message: unknown): Promise<void> {
  const bytes = encoder.encode(`${JSON.stringify(message)}\n`);
  let written = 0;
  while (written < bytes.length) {
    written += await Deno.stdout.write(bytes.subarray(written));
  }
}

/** Ask the parent what status `token` gets for `access` on `repo`. */
function ask(question: {
  kind: "git" | "api";
  access: "read" | "write";
  repo: string;
  token: string | undefined;
}): Promise<Answer> {
  const id = nextId++;
  return new Promise<Answer>((resolve, reject) => {
    pending.set(id, resolve);
    tell({ id, ...question, token: question.token ?? null }).catch(reject);
  });
}

/** The token a request presented: Basic password, `token` or `Bearer`. */
function presentedToken(authorization: string | null): string | undefined {
  if (authorization === null) return undefined;
  const basic = /^Basic (.+)$/i.exec(authorization);
  if (basic !== null) {
    const decoded = atob(basic[1]!);
    const colon = decoded.indexOf(":");
    return colon === -1 ? undefined : decoded.slice(colon + 1);
  }
  return /^(?:token|Bearer) (.+)$/i.exec(authorization)?.[1];
}

function refusal(status: number): Response {
  return new Response(status === 401 ? "Bad credentials" : "Forbidden", {
    status,
    headers: status === 401
      ? { "WWW-Authenticate": 'Basic realm="fixture"' }
      : {},
  });
}

/** Index just past the blank line ending the CGI headers, and its start. */
function headerEnd(out: Uint8Array): { at: number; body: number } {
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i] === 0x0a && out[i + 1] === 0x0a) return { at: i, body: i + 2 };
    if (
      out[i] === 0x0d && out[i + 1] === 0x0a && out[i + 2] === 0x0d &&
      out[i + 3] === 0x0a
    ) {
      return { at: i, body: i + 4 };
    }
  }
  throw new Error("git http-backend wrote no CGI headers");
}

/** Turn `git http-backend` output into a response. */
function parseCgi(out: Uint8Array): Response {
  const end = headerEnd(out);
  const head = new TextDecoder().decode(out.subarray(0, end.at));
  const headers = new Headers();
  let status = 200;
  for (const line of head.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
    else headers.append(name, value);
  }
  return new Response(out.slice(end.body), { status, headers });
}

/** Run `git http-backend` for one granted request. */
async function cgi(
  req: Request,
  url: URL,
  body: Uint8Array,
  workflows: boolean,
): Promise<Response> {
  const env: Record<string, string> = {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: projectRoot!,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_PROJECT_ROOT: projectRoot!,
    GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: url.pathname,
    REQUEST_METHOD: req.method,
    QUERY_STRING: url.search.replace(/^\?/, ""),
    CONTENT_LENGTH: String(body.byteLength),
    REMOTE_USER: "x-access-token",
    REMOTE_ADDR: "127.0.0.1",
    FIXTURE_WORKFLOWS: workflows ? "write" : "none",
  };
  const optional: Record<string, string | null> = {
    CONTENT_TYPE: req.headers.get("content-type"),
    HTTP_CONTENT_ENCODING: req.headers.get("content-encoding"),
    HTTP_GIT_PROTOCOL: req.headers.get("git-protocol"),
  };
  for (const [name, value] of Object.entries(optional)) {
    if (value !== null) env[name] = value;
  }
  const child = new Deno.Command(httpBackend!, {
    env,
    clearEnv: true,
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const feed = (async () => {
    const writer = child.stdin.getWriter();
    await writer.write(body);
    await writer.close();
  })();
  const [, out] = await Promise.all([feed, child.output()]);
  return parseCgi(out.stdout);
}

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const body = new Uint8Array(await req.arrayBuffer());
  const token = presentedToken(req.headers.get("authorization"));
  const git = /^\/([^/]+\/[^/]+)\.git\/.*$/.exec(url.pathname);
  if (git !== null) {
    const access = url.searchParams.get("service") === "git-receive-pack" ||
        url.pathname.endsWith("/git-receive-pack")
      ? "write"
      : "read";
    const { status, workflows } = await ask({
      kind: "git",
      access,
      repo: git[1]!,
      token,
    });
    return status === 200
      ? await cgi(req, url, body, workflows)
      : refusal(status);
  }
  const api = /^\/repos\/([^/]+\/[^/]+)\/(?:issues\/\d+(?:\/comments)?|pulls)$/
    .exec(url.pathname);
  if (api !== null || url.pathname === "/installation/repositories") {
    const access = req.method === "POST" ? "write" : "read";
    const repo = api?.[1] ?? "*";
    const { status } = await ask({ kind: "api", access, repo, token });
    if (status !== 200) return refusal(status);
    return Response.json({ ok: true }, {
      status: access === "write" ? 201 : 200,
    });
  }
  return new Response("not found", { status: 404 });
}

const server = Deno.serve(
  {
    hostname: "127.0.0.1",
    port: 0,
    onListen: ({ port }) => void tell({ port }),
  },
  handle,
);

// Answers arrive one JSON line each; end of input shuts the server down.
let buffered = "";
for await (
  const chunk of Deno.stdin.readable.pipeThrough(new TextDecoderStream())
) {
  buffered += chunk;
  let newline = buffered.indexOf("\n");
  while (newline !== -1) {
    const line = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    const answer = JSON.parse(line) as {
      id: number;
      status: number;
      workflows?: boolean;
    };
    pending.get(answer.id)?.({
      status: answer.status,
      workflows: answer.workflows ?? false,
    });
    pending.delete(answer.id);
    newline = buffered.indexOf("\n");
  }
}
await server.shutdown();
