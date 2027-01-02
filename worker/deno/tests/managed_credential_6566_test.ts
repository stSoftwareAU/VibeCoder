/**
 * The managed-mode worker credential: capped, verified, renewed with bounded
 * retry and fail-closed (Issue #6566). GitHub and the clock are both stubbed.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  _resetGhSpawnRunner,
  _setGhSpawnRunner,
  resetGhRestageAttempts,
  spawnGh,
} from "../lib/gh_spawn.ts";
import {
  APP_AUTH_REQUIRED_EVENT,
  GitHubApiError,
  githubApiError,
  GitHubAppAuthRequiredError,
} from "../lib/github_app_auth.ts";
import {
  classifyCredentialFailure,
  type ManagedCredentialDeps,
  mintManagedCoordinatorToken,
  setManagedCredentialPolicy,
} from "../lib/managed_credential.ts";
import { readCredentialHealth } from "../lib/managed_credential_health.ts";
import { envFrom } from "./support/env_lookup.ts";
import {
  APP_ID,
  captureError,
  HOUR,
  INSTALLATION_ID,
  INSTALLATION_URL,
  json,
  keyFile,
  MINUTE,
  REVOKE_URL,
  TOKENS_URL,
  withTempDir,
} from "./support/agent_run_credential_fixtures.ts";

interface Posted {
  repositories?: string[];
  permissions?: Record<string, string>;
}

/** A GitHub stand-in that grants what is asked unless a test says otherwise. */
function github(now: () => number) {
  const state = {
    posts: [] as Posted[],
    requests: 0,
    revoked: [] as string[],
    minted: 0,
    /** Answers that pre-empt the next token requests. */
    failures: [] as (() => Response)[],
    /** Answers that pre-empt the next installation reads. */
    installationFailures: [] as (() => Response)[],
    /** Bare repository names the App is installed on; `undefined` is all. */
    installed: undefined as string[] | undefined,
    extraPermissions: {} as Record<string, string>,
    extraRepositories: [] as string[],
    revokeStatus: 204,
  };
  const fetchFn = (url: string | URL, init?: RequestInit) => {
    const href = String(url);
    const method = init?.method ?? "GET";
    state.requests++;
    if (method === "DELETE" && href === REVOKE_URL) {
      state.revoked.push(
        new Headers(init?.headers).get("Authorization")!.slice(7),
      );
      return Promise.resolve(
        new Response(null, { status: state.revokeStatus }),
      );
    }
    if (method === "GET" && href === INSTALLATION_URL) {
      const refused = state.installationFailures.shift();
      if (refused) return Promise.resolve(refused());
      return Promise.resolve(json(200, {
        account: { login: "acme" },
        permissions: {
          contents: "write",
          pull_requests: "write",
          issues: "write",
          metadata: "read",
          administration: "write",
          organization_administration: "write",
        },
      }));
    }
    if (href.startsWith("https://api.github.com/installation/repositories")) {
      const names = state.installed ?? [];
      return Promise.resolve(json(200, {
        total_count: names.length,
        repositories: names.map((name) => ({ full_name: `acme/${name}` })),
      }));
    }
    assertEquals(href, TOKENS_URL);
    const body = JSON.parse(String(init?.body)) as Posted;
    state.posts.push(body);
    const failure = state.failures.shift();
    if (failure) return Promise.resolve().then(failure);
    const installed = state.installed;
    if (
      installed && body.repositories?.some((name) => !installed.includes(name))
    ) {
      return Promise.resolve(json(422, { message: "not accessible" }));
    }
    return Promise.resolve(json(201, {
      token: `ghs_test_${++state.minted}`,
      expires_at: new Date(now() + HOUR).toISOString(),
      permissions: { ...body.permissions, ...state.extraPermissions },
      ...(body.repositories === undefined ? {} : {
        repositories: [
          ...body.repositories.map((name) => `acme/${name}`),
          ...state.extraRepositories,
        ].map((full_name) => ({ full_name })),
      }),
    }));
  };
  return { state, fetchFn };
}

/** A managed host with a fake clock, GitHub, logger and ledger. */
async function withHost(
  body: (host: {
    gh: ReturnType<typeof github>["state"];
    env: ReturnType<typeof envFrom>;
    deps: ManagedCredentialDeps;
    events: string[];
    waits: number[];
    healthFile: string;
    advance: (ms: number) => void;
  }) => Promise<void>,
): Promise<void> {
  await withTempDir(async (dir) => {
    setManagedCredentialPolicy(undefined);
    let time = Date.parse("2027-01-01T00:00:00Z");
    const now = () => time;
    const { state, fetchFn } = github(now);
    const events: string[] = [];
    const waits: number[] = [];
    const env = envFrom({
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_INSTALLATION_ID: INSTALLATION_ID,
      GITHUB_APP_PRIVATE_KEY_PATH: await keyFile(dir),
      GITHUB_APP_REQUIRED: "true",
    });
    try {
      await body({
        gh: state,
        env,
        deps: {
          fetchFn,
          now,
          sleep: (ms) => {
            waits.push(ms);
            return Promise.resolve();
          },
          logger: {
            security: (event, details) =>
              void events.push(`${event} ${details}`),
          },
        },
        events,
        waits,
        healthFile: `${dir}/health.json`,
        advance: (ms) => void (time += ms),
      });
    } finally {
      setManagedCredentialPolicy(undefined);
    }
  });
}

const eventsNamed = (events: string[], name: string) =>
  events.filter((event) => event.startsWith(`${name} `));

const status = (code: number, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify({ message: "Injected failure" }), {
    status: code,
    headers,
  });

const READ = {
  contents: "read",
  metadata: "read",
  issues: "read",
  pull_requests: "read",
};
const WRITE = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  metadata: "read",
  administration: "read",
};

Deno.test("managed credential - a claimed run gets exactly its repositories, administration never above read (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps }) => {
    const token = await mintManagedCoordinatorToken(env, ["acme/app"], deps);
    assertEquals(token, "ghs_test_1");
    assertEquals(gh.posts, [{ repositories: ["app"], permissions: WRITE }]);
  });
});

Deno.test("managed credential - an unclaimed run covers the coordination repositories (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps }) => {
    setManagedCredentialPolicy({
      coordinationRepositories: ["acme/app", "acme/lib"],
    });
    await mintManagedCoordinatorToken(env, null, deps);
    assertEquals(gh.posts, [
      { repositories: ["app", "lib"], permissions: WRITE },
    ]);
  });
});

Deno.test("managed credential - an unscoped token never writes (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps }) => {
    await mintManagedCoordinatorToken(env, null, deps);
    assertEquals(gh.posts, [{ permissions: READ }]);
  });
});

Deno.test("managed credential - an uninstalled repository is dropped and named (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps, events }) => {
    setManagedCredentialPolicy({
      coordinationRepositories: ["acme/app", "acme/gone", "other/elsewhere"],
    });
    gh.installed = ["app"];
    await mintManagedCoordinatorToken(env, null, deps);
    assertEquals(gh.posts.map((p) => p.repositories), [
      ["app", "gone"],
      undefined,
      ["app"],
    ]);
    assertEquals(gh.posts[1]!.permissions, { metadata: "read" });
    assertEquals(gh.revoked.length, 1, "the discovery token is revoked");
    const [line, ...rest] = eventsNamed(
      events,
      "GITHUB_APP_REPOSITORY_NOT_INSTALLED",
    );
    assertEquals(rest, []);
    assertStringIncludes(line!, "acme/gone");
    assertStringIncludes(line!, "other/elsewhere");
  });
});

Deno.test("managed credential - no installed repository is a permanent refusal (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps, waits }) => {
    setManagedCredentialPolicy({ coordinationRepositories: ["acme/gone"] });
    gh.installed = [];
    const error = await captureError(
      mintManagedCoordinatorToken(env, null, deps),
    );
    assert(error instanceof GitHubAppAuthRequiredError);
    assertStringIncludes(error.message, "acme/gone");
    assertEquals(waits, []);
  });
});

Deno.test("managed credential - a token is renewed ten minutes before expiry (Issue #6566)", async () => {
  await withHost(async ({ env, deps, advance }) => {
    const mint = () => mintManagedCoordinatorToken(env, ["acme/app"], deps);
    assertEquals(await mint(), "ghs_test_1");
    advance(HOUR - 10 * MINUTE - 1);
    assertEquals(await mint(), "ghs_test_1");
    advance(1);
    assertEquals(await mint(), "ghs_test_2");
  });
});

Deno.test("managed credential - two transient failures then success (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps, waits, healthFile }) => {
    setManagedCredentialPolicy({ coordinationRepositories: [], healthFile });
    gh.failures = [status(502), () => {
      throw new TypeError("error sending request");
    }];
    assertEquals(
      await mintManagedCoordinatorToken(env, ["acme/app"], deps),
      "ghs_test_1",
    );
    assertEquals(waits, [1000, 4000]);
    const health = await readCredentialHealth(healthFile);
    assert(health.kind === "record");
    const record = health.ledger.scopes["acme/app"];
    assertEquals(record?.status, "healthy");
    assertEquals(record?.consecutiveFailures, 0);
  });
});

Deno.test("managed credential - a rate-limit body on the installation read is retried (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps, waits }) => {
    // Only the body says it: no retry-after and no rate-limit header.
    gh.installationFailures = [() =>
      new Response(
        JSON.stringify({ message: "You have exceeded a secondary rate limit" }),
        { status: 403 },
      )];
    assertEquals(
      await mintManagedCoordinatorToken(env, ["acme/app"], deps),
      "ghs_test_1",
    );
    assertEquals(waits, [1000]);
  });
});

Deno.test("managed credential - a permanent failure is tried once, cools down, then recovers (Issue #6566)", async () => {
  await withHost(
    async ({ gh, env, deps, events, waits, healthFile, advance }) => {
      setManagedCredentialPolicy({ coordinationRepositories: [], healthFile });
      const mint = () => mintManagedCoordinatorToken(env, ["acme/app"], deps);
      gh.failures = [status(401)];
      const first = await captureError(mint());
      assert(first instanceof GitHubAppAuthRequiredError);
      assertStringIncludes(first.message, "401");
      assertEquals([gh.posts.length, waits.length], [1, 0]);
      const requests = gh.requests;
      advance(5 * MINUTE - 1);
      const again = await captureError(mint());
      assertEquals(again.message, first.message);
      assertEquals(gh.requests, requests, "no request inside the cool-down");
      assertEquals(eventsNamed(events, APP_AUTH_REQUIRED_EVENT).length, 1);
      assertEquals(
        eventsNamed(events, "GITHUB_APP_CREDENTIAL_ALERT").length,
        1,
      );
      advance(1);
      assertEquals(await mint(), "ghs_test_1");
      assertEquals(
        eventsNamed(events, "GITHUB_APP_CREDENTIAL_RECOVERED").length,
        1,
      );
    },
  );
});

Deno.test("managed credential - a still-valid token survives a failed renewal until it expires (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps, events, advance }) => {
    const mint = () => mintManagedCoordinatorToken(env, ["acme/app"], deps);
    await mint();
    advance(HOUR - 5 * MINUTE);
    gh.failures = [status(500), status(500), status(500)];
    assertEquals(await mint(), "ghs_test_1");
    assertEquals(await mint(), "ghs_test_1");
    assertEquals(gh.posts.length, 4, "the cool-down sends nothing");
    assertEquals(
      eventsNamed(events, "GITHUB_APP_RENEWAL_DEFERRED").length,
      1,
    );
    advance(5 * MINUTE - 30_000);
    gh.failures = [status(500), status(500), status(500)];
    const error = await captureError(mint());
    assert(error instanceof GitHubAppAuthRequiredError);
    assertEquals(eventsNamed(events, APP_AUTH_REQUIRED_EVENT).length, 1);
  });
});

Deno.test("managed credential - retry-after is honoured and capped (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps, waits }) => {
    gh.failures = [
      status(429, { "retry-after": "2" }),
      status(403, { "retry-after": "3600" }),
    ];
    await mintManagedCoordinatorToken(env, ["acme/app"], deps);
    assertEquals(waits, [2000, 10_000]);
  });
});

Deno.test("managed credential - failures are classified (Issue #6566)", () => {
  const api = (code: number, rateLimited = false) =>
    classifyCredentialFailure(new GitHubApiError("x", code, { rateLimited }));
  assertEquals([408, 425, 429, 500, 503].map((c) => api(c)), [
    "transient",
    "transient",
    "transient",
    "transient",
    "transient",
  ]);
  assertEquals([401, 403, 404, 422].map((c) => api(c)), [
    "permanent",
    "permanent",
    "permanent",
    "permanent",
  ]);
  assertEquals(api(403, true), "transient");
  for (
    const err of [
      new TypeError("fetch failed"),
      new DOMException("aborted", "AbortError"),
      new DOMException("late", "TimeoutError"),
      new Error("Request timed out after 30000ms: https://api.github.com"),
    ]
  ) {
    assertEquals(classifyCredentialFailure(err), "transient");
  }
  assertEquals(
    classifyCredentialFailure(new Error("bad private key")),
    "permanent",
  );
});

Deno.test("managed credential - concurrent callers share one mint (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps }) => {
    const mint = () => mintManagedCoordinatorToken(env, ["acme/app"], deps);
    assertEquals(await Promise.all([mint(), mint()]), [
      "ghs_test_1",
      "ghs_test_1",
    ]);
    assertEquals(gh.posts.length, 1);
  });
});

Deno.test("managed credential - a wider grant is revoked and refused (Issue #6566)", async () => {
  for (
    const [widen, named] of [
      [{ extraPermissions: { packages: "write" } }, "packages"],
      [{ extraPermissions: { administration: "write" } }, "administration"],
      [{ extraRepositories: ["acme/other"] }, "acme/other"],
    ] as const
  ) {
    await withHost(async ({ gh, env, deps, events }) => {
      Object.assign(gh, widen);
      const error = await captureError(
        mintManagedCoordinatorToken(env, ["acme/app"], deps),
      );
      assert(error instanceof GitHubAppAuthRequiredError);
      assertStringIncludes(error.message, named);
      assertEquals(gh.revoked, ["ghs_test_1"]);
      assert(!`${error.message} ${events.join(" ")}`.includes("ghs_test_1"));
    });
  }
});

Deno.test("managed credential - a failed revoke is logged and the refusal stays (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps, events }) => {
    gh.extraPermissions = { packages: "write" };
    gh.revokeStatus = 500;
    const error = await captureError(
      mintManagedCoordinatorToken(env, ["acme/app"], deps),
    );
    assert(error instanceof GitHubAppAuthRequiredError);
    assertStringIncludes(error.message, "packages");
    const [line, ...rest] = eventsNamed(
      events,
      "GITHUB_APP_TOKEN_REVOKE_FAILED",
    );
    assertEquals(rest, []);
    assertStringIncludes(line!, "500");
    assert(!events.join(" ").includes("ghs_test_1"));
  });
});

Deno.test("managed credential - another scope's success does not clear a failing one (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps, events, healthFile }) => {
    setManagedCredentialPolicy({
      coordinationRepositories: ["acme/lib"],
      healthFile,
    });
    gh.failures = [status(401)];
    await captureError(
      mintManagedCoordinatorToken(env, ["acme/Web", "acme/app"], deps),
    );
    await mintManagedCoordinatorToken(env, null, deps);
    const health = await readCredentialHealth(healthFile);
    assert(health.kind === "record");
    assertEquals(
      health.ledger.scopes["acme/app,acme/web"]?.status,
      "failing",
    );
    assertEquals(health.ledger.scopes.coordination?.status, "healthy");
    assertEquals(
      eventsNamed(events, "GITHUB_APP_CREDENTIAL_RECOVERED"),
      [],
    );
    const [alert] = eventsNamed(events, "GITHUB_APP_CREDENTIAL_ALERT");
    assertStringIncludes(alert!, "acme/app,acme/web");
  });
});

Deno.test("managed credential - two scopes never share a token (Issue #6566)", async () => {
  await withHost(async ({ env, deps }) => {
    const a = await mintManagedCoordinatorToken(env, ["acme/app"], deps);
    const b = await mintManagedCoordinatorToken(env, ["acme/lib"], deps);
    assert(a !== b);
  });
});

Deno.test("managed credential - an incomplete App or empty scope is refused without a request (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps, events }) => {
    for (
      const attempt of [
        mintManagedCoordinatorToken(envFrom({}), ["acme/app"], deps),
        mintManagedCoordinatorToken(env, [], deps),
      ]
    ) {
      assert(await captureError(attempt) instanceof GitHubAppAuthRequiredError);
    }
    assertEquals(gh.requests, 0);
    assertEquals(eventsNamed(events, APP_AUTH_REQUIRED_EVENT).length, 2);
  });
});

Deno.test("spawnGh - managed mode never re-stages the shared login (Issue #6566)", async () => {
  await withTempDir(async (home) => {
    await Deno.mkdir(`${home}/.vibe-coder/credentials/gh`, { recursive: true });
    await Deno.writeTextFile(
      `${home}/.vibe-coder/credentials/gh/hosts.yml`,
      "github.com:\n",
    );
    try {
      for (const managed of [true, false]) {
        const hostVars: Record<string, string> = {
          HOME: home,
          VIBE_STATE_DIR: `${home}/state`,
          GH_CONFIG_DIR: `${home}/gone`,
          ...(managed ? { GITHUB_APP_REQUIRED: "true" } : {}),
        };
        resetGhRestageAttempts();
        let calls = 0;
        _setGhSpawnRunner(() => {
          calls++;
          return Promise.resolve({
            code: 4,
            success: false,
            stdout: "",
            stderr: "please run: gh auth login",
          });
        });
        await spawnGh(["api", "user"], {
          hostEnv: envFrom(hostVars),
          setHostEnv: (name, value) => {
            hostVars[name] = value;
          },
        });
        assertEquals(calls, managed ? 1 : 2);
        assertEquals(
          hostVars.GH_CONFIG_DIR,
          managed ? `${home}/gone` : `${home}/state/gh-config`,
        );
      }
    } finally {
      _resetGhSpawnRunner();
      resetGhRestageAttempts();
    }
  });
});

Deno.test("managed credential - a dropped connection and a rate-limit body are transient (Issue #6566)", () => {
  assertEquals(
    classifyCredentialFailure(new Error("connection reset by peer")),
    "transient",
  );
  const refused = githubApiError(
    "x",
    new Response(null, { status: 403 }),
    JSON.stringify({ message: "You have exceeded a secondary rate limit" }),
  );
  assertEquals(classifyCredentialFailure(refused), "transient");
});

/** Fills the credential cache (16 entries) exactly. */
const fillCache = async (mint: (repo: string) => Promise<string>) => {
  for (let i = 0; i < 16; i++) await mint(`acme/r${i}`);
};

Deno.test("managed credential - past the cache limit the newest scope keeps its token (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps }) => {
    const mint = (repo: string) =>
      mintManagedCoordinatorToken(env, [repo], deps);
    await fillCache(mint);
    for (const repo of ["acme/r16", "acme/r17"]) {
      const token = await mint(repo);
      const posts = gh.posts.length;
      assertEquals(await mint(repo), token);
      assertEquals(gh.posts.length, posts, "no new mint request");
    }
  });
});

Deno.test("managed credential - past the cache limit a failed scope still cools down (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps }) => {
    const mint = (repo: string) =>
      mintManagedCoordinatorToken(env, [repo], deps);
    await fillCache(mint);
    gh.failures = [status(401)];
    await captureError(mint("acme/r16"));
    const requests = gh.requests;
    const again = await captureError(mint("acme/r16"));
    assert(again instanceof GitHubAppAuthRequiredError);
    assertEquals(gh.requests, requests, "no request inside the cool-down");
  });
});

Deno.test("managed credential - past the cache limit a scope with a mint in flight keeps its token (Issue #6566)", async () => {
  await withHost(async ({ gh, env, deps }) => {
    const held = Promise.withResolvers<void>();
    const fetchFn = deps.fetchFn!;
    const holding: ManagedCredentialDeps = {
      ...deps,
      fetchFn: async (url, init) => {
        if (String(init?.body).includes('"r16"')) await held.promise;
        return await fetchFn(url, init);
      },
    };
    const mint = (repo: string) =>
      mintManagedCoordinatorToken(env, [repo], holding);
    await fillCache(mint);
    const pending = mint("acme/r16");
    await mint("acme/r17");
    held.resolve();
    const token = await pending;
    const posts = gh.posts.length;
    assertEquals(await mint("acme/r16"), token);
    assertEquals(gh.posts.length, posts, "no new mint request");
  });
});
