/**
 * Tests for the release check library (Issue #689, part of #674).
 *
 * Everything here runs against injected deps — no `gh`, no git, no network —
 * because this code runs on the launch path where a failed check must degrade
 * to a warning rather than an exception. The properties under test are the
 * release series definition (numeric order, pre-releases and moving names
 * ignored), a pin comparison that refuses to guess for a commit SHA, and a
 * manifest lookup that tells "this release predates the manifest" apart from
 * "GitHub could not be reached".
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  compareToPin,
  createDefaultReleaseCheckDeps,
  latestRelease,
  type ReleaseCheckDeps,
  type ReleaseRef,
  releaseToolVersions,
} from "../lib/release_check.ts";
import { formatReleaseManifest } from "../lib/release_manifest.ts";
import {
  type FakeGh,
  releaseCheckout,
  releaseList,
} from "./support/release_program.ts";
import { realVibecoderPath } from "./support/log_dir_program.ts";
import type { SubprocessResult } from "../lib/subprocess_timeout.ts";
import type { Result } from "../types.ts";

/** A successful `gh` invocation carrying `stdout`. */
function ghOk(stdout: string): Result<SubprocessResult> {
  return {
    ok: true,
    value: { success: true, code: 0, stdout, stderr: "", timedOut: false },
  };
}

/** A `gh` invocation that exited non-zero. */
function ghFailed(stderr: string, code = 1): Result<SubprocessResult> {
  return {
    ok: true,
    value: { success: false, code, stdout: "", stderr, timedOut: false },
  };
}

/** A `gh` invocation the timeout helper killed. */
function ghTimedOut(): Result<SubprocessResult> {
  return {
    ok: true,
    value: {
      success: false,
      code: 124,
      stdout: "",
      stderr: "",
      timedOut: true,
    },
  };
}

/** A `withTempFile` fake that records what was staged (Issue #5677). */
function fakeWithTempFile(
  staged?: string[],
): ReleaseCheckDeps["withTempFile"] {
  return async <T>(contents: string, use: (path: string) => Promise<T>) => {
    staged?.push(contents);
    return { ok: true, value: await use("/fake-tmp/tool-versions.json") };
  };
}

/** The manifest lookup never asks for the newest release; reaching this is a fault. */
function neverLooksUpTheNewest(): Promise<Result<ReleaseRef | null>> {
  return Promise.reject(
    new Error("the manifest lookup does not look up the newest release"),
  );
}

/** Deps whose `gh` responses are keyed by the sub-command being run. */
function deps(
  responses: Record<string, Result<SubprocessResult>>,
  options?: {
    repo?: Result<string>;
    calls?: string[][];
    staged?: string[];
  },
): ReleaseCheckDeps {
  return {
    latestRelease: neverLooksUpTheNewest,
    resolveRepo: () =>
      Promise.resolve(options?.repo ?? { ok: true, value: "stSoftwareAU/Vc" }),
    withTempFile: fakeWithTempFile(options?.staged),
    runGh: (args) => {
      options?.calls?.push([...args]);
      const key = args[0] ?? "";
      const response = responses[key];
      if (!response) throw new Error(`no canned response for gh ${key}`);
      return Promise.resolve(response);
    },
  };
}

/**
 * Ask the program (`vibecoder release-check latest`, Issue #6369) for the
 * newest release of a checkout whose `gh` does `gh` and whose origin is
 * `origin`, through the default deps.
 */
async function newest(gh: FakeGh, origin?: string) {
  const checkout = await releaseCheckout({ config: null, gh, origin });
  try {
    const result = await latestRelease(
      createDefaultReleaseCheckDeps(checkout.dir, undefined, {
        binary: checkout.binary,
        env: checkout.env,
      }),
    );
    return { result, ghCalls: await checkout.ghCalls() };
  } finally {
    await checkout.cleanup();
  }
}

Deno.test("latestRelease - newest by numeric segment order, not lexical", async () => {
  const { result } = await newest({
    stdout: releaseList(["1.0.9", "1.0.10", "1.0.2"]),
  });
  assert(result.ok, result.ok ? "" : result.error.message);
  assertEquals(result.value, { tag: "1.0.10" });
});

Deno.test("latestRelease - ignores pre-releases, build metadata and moving names", async () => {
  const { result } = await newest({
    stdout: releaseList([
      "1.0.7",
      "2.0.0-rc1",
      "2.0.0+build.5",
      "latest",
      "nightly",
      "v1.0.8",
    ]),
  });
  assert(result.ok, result.ok ? "" : result.error.message);
  assertEquals(result.value, { tag: "v1.0.8" });
});

Deno.test("latestRelease - skips draft and pre-release marked releases", async () => {
  const { result } = await newest({
    stdout: JSON.stringify([
      { tagName: "2.0.0", isDraft: true, isPrerelease: false },
      { tagName: "1.9.0", isDraft: false, isPrerelease: true },
      { tagName: "1.0.8", isDraft: false, isPrerelease: false },
    ]),
  });
  assert(result.ok, result.ok ? "" : result.error.message);
  assertEquals(result.value, { tag: "1.0.8" });
});

Deno.test("latestRelease - no releases yet is a clean empty outcome", async () => {
  const empty = await newest({ stdout: "[]" });
  assert(empty.result.ok, empty.result.ok ? "" : empty.result.error.message);
  assertEquals(empty.result.value, null);

  const onlyMoving = await newest({
    stdout: releaseList(["latest", "1.0.0-rc1"]),
  });
  assert(
    onlyMoving.result.ok,
    onlyMoving.result.ok ? "" : onlyMoving.result.error.message,
  );
  assertEquals(onlyMoving.result.value, null);
});

Deno.test("latestRelease - asks gh for the checkout's own repository", async () => {
  const { result, ghCalls } = await newest(
    { stdout: releaseList(["1.0.1"]) },
    "git@github.com:stSoftwareAU/VibeCoder.git",
  );
  assert(result.ok, result.ok ? "" : result.error.message);
  assertEquals(ghCalls.length, 1);
  assert(
    ghCalls[0]!.includes("stSoftwareAU/VibeCoder"),
    `repository not passed to gh: ${ghCalls[0]!.join(" ")}`,
  );
});

Deno.test("latestRelease - an unresolvable origin is a failed Result, and gh is not asked", async () => {
  const { result, ghCalls } = await newest(
    { stdout: releaseList(["1.0.1"]) },
    "https://gitlab.com/org/repo.git",
  );
  assert(!result.ok);
  assertEquals(
    result.error.message,
    "cannot resolve the repository this checkout was cloned from: origin " +
      "is not a GitHub repository: https://gitlab.com/org/repo.git",
  );
  assertEquals(ghCalls, []);
});

Deno.test("latestRelease - a non-zero gh exit reports the stderr", async () => {
  const { result } = await newest({
    stderr: "HTTP 401: Bad credentials",
    exit: 1,
  });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "Bad credentials");
  assertStringIncludes(result.error.message, "exit code 1");
});

Deno.test("latestRelease - a network failure is a failed Result, not a throw", async () => {
  const { result } = await newest({
    stderr: "error connecting to api.github.com: dns lookup failed",
    exit: 1,
  });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "dns lookup failed");
});

Deno.test("latestRelease - unreadable gh output is a failed Result", async () => {
  const { result } = await newest({ stdout: "not json" });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "gh release list");
});

/**
 * The default deps' `resolveRepo`, asked of the real program
 * (`vibecoder release-check repo`) about a checkout whose origin is `origin`.
 */
async function programDeps(origin?: string) {
  const checkout = await releaseCheckout({ config: null, origin });
  return {
    deps: createDefaultReleaseCheckDeps(checkout.dir, undefined, {
      binary: checkout.binary,
      env: checkout.env,
    }),
    cleanup: checkout.cleanup,
  };
}

Deno.test("resolveRepo - the default deps name the origin's owner/repo through the program", async () => {
  const { deps, cleanup } = await programDeps();
  try {
    assertEquals(await deps.resolveRepo(), { ok: true, value: "org/repo" });
  } finally {
    await cleanup();
  }
});

Deno.test("resolveRepo - an origin outside GitHub is a failed Result, prefixed once by its caller", async () => {
  const { deps, cleanup } = await programDeps(
    "https://gitlab.com/org/repo.git",
  );
  try {
    const repo = await deps.resolveRepo();
    assert(!repo.ok);
    assertStringIncludes(
      repo.error.message,
      "origin is not a GitHub repository: https://gitlab.com/org/repo.git",
    );
    const lookup = await releaseToolVersions("1.0.8", deps);
    assert(!lookup.ok);
    const prefix =
      "cannot resolve the repository this checkout was cloned from";
    assertEquals(lookup.error.message.split(prefix).length - 1, 1);
    assertStringIncludes(lookup.error.message, "gitlab.com/org/repo.git");
  } finally {
    await cleanup();
  }
});

Deno.test("latestRelease - an App-required checkout is looked up with the minted App token, never the ambient login (Issue #5861)", async () => {
  const ask = async (mintAppToken: () => Promise<string | undefined>) => {
    const checkout = await releaseCheckout({
      config: { github_app_required: true },
      gh: { stdout: releaseList(["1.0.5"]) },
    });
    try {
      const result = await latestRelease(
        createDefaultReleaseCheckDeps(checkout.dir, undefined, {
          binary: checkout.binary,
          env: checkout.env,
          mintAppToken,
        }),
      );
      return { result, ghCalls: await checkout.ghCalls() };
    } finally {
      await checkout.cleanup();
    }
  };
  const minted = await ask(() => Promise.resolve("ghs_minted"));
  assertEquals(minted.result, { ok: true, value: { tag: "1.0.5" } });

  const none = await ask(() => Promise.resolve(undefined));
  assert(!none.result.ok);
  assertStringIncludes(none.result.error.message, "github_app_required is set");
  assertEquals(none.ghCalls, []);
});

Deno.test("latestRelease - with configPath, the App configured only in .config.json mints the token gh uses (setup, Issue #6369)", async () => {
  const checkout = await releaseCheckout({
    config: {
      github_app_required: true,
      github_app_id: "1234",
      github_app_installation_id: "5678",
      github_app_private_key_path: "~/app.pem",
    },
    gh: { stdout: releaseList(["1.0.5"]) },
  });
  try {
    const seen: Record<string, string | undefined> = {};
    const result = await latestRelease(
      createDefaultReleaseCheckDeps(checkout.dir, undefined, {
        binary: checkout.binary,
        env: checkout.env,
        configPath: `${checkout.dir}/.config.json`,
        mintAppToken: (env) => {
          for (
            const name of [
              "GITHUB_APP_ID",
              "GITHUB_APP_INSTALLATION_ID",
              "GITHUB_APP_PRIVATE_KEY_PATH",
              "GITHUB_APP_REQUIRED",
            ]
          ) seen[name] = env(name);
          return Promise.resolve("ghs_minted");
        },
      }),
    );
    assertEquals(result, { ok: true, value: { tag: "1.0.5" } });
    assertEquals(seen, {
      GITHUB_APP_ID: "1234",
      GITHUB_APP_INSTALLATION_ID: "5678",
      GITHUB_APP_PRIVATE_KEY_PATH: `${checkout.ghDir}/app.pem`,
      GITHUB_APP_REQUIRED: "true",
    });
    assertEquals((await checkout.ghCalls()).length, 1);
  } finally {
    await checkout.cleanup();
  }
});

Deno.test("latestRelease - a program that cannot be started is a failed Result naming it", async () => {
  const result = await latestRelease(
    createDefaultReleaseCheckDeps("/tmp", undefined, {
      binary: "/nonexistent-release-check-test/vibecoder",
    }),
  );
  assert(!result.ok);
  assertStringIncludes(
    result.error.message,
    "could not run /nonexistent-release-check-test/vibecoder release-check",
  );
});

Deno.test("latestRelease - a thrown dependency is caught, never propagated", async () => {
  const result = await latestRelease({
    latestRelease: () => {
      throw new Error("subprocess exploded");
    },
    resolveRepo: () => Promise.resolve({ ok: true, value: "stSoftwareAU/Vc" }),
    withTempFile: fakeWithTempFile(),
    runGh: () => Promise.reject(new Error("never asked")),
  });
  assert(!result.ok);
  assertStringIncludes(result.error.message, "subprocess exploded");
});

/** `compareToPin`, answered by the program on this test's PATH. */
function compare(pinnedRef: string, latest: string) {
  return compareToPin(pinnedRef, latest, { binary: realVibecoderPath() });
}

Deno.test("compareToPin - a pin behind the newest release reports newer", async () => {
  const result = await compare("1.0.7", "1.0.10");
  assert(result.ok, result.ok ? "" : result.error.message);
  assertEquals(result.value, {
    comparable: true,
    current: "1.0.7",
    latest: "1.0.10",
    newer: true,
  });
});

Deno.test("compareToPin - an equal pin is not newer", async () => {
  const result = await compare("v1.0.8", "1.0.8");
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(result.value.comparable);
  assertEquals(result.value.newer, false);
});

Deno.test("compareToPin - a pin ahead of the newest release is not newer", async () => {
  const result = await compare("1.1.0", "1.0.10");
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(result.value.comparable);
  assertEquals(result.value.newer, false);
});

Deno.test("compareToPin - a commit SHA is not orderable and never reports newer", async () => {
  const sha = "3f2a1b9c4d5e6f708192a3b4c5d6e7f809a1b2c3";
  const result = await compare(sha, "1.0.10");
  assert(result.ok, result.ok ? "" : result.error.message);
  assertEquals(result.value.comparable, false);
  assertEquals(result.value.newer, undefined);
  assertEquals(result.value.current, sha);
  assertEquals(result.value.latest, "1.0.10");
  assert(!result.value.comparable);
  assertStringIncludes(result.value.reason, "commit SHA");
  assertStringIncludes(result.value.reason, "1.0.10");
});

Deno.test("compareToPin - a short commit SHA is treated the same way", async () => {
  const result = await compare("3f2a1b9", "1.0.10");
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(!result.value.comparable);
  assertStringIncludes(result.value.reason, "commit SHA");
});

Deno.test("compareToPin - a ref that is neither a tag nor a SHA says so", async () => {
  const result = await compare("main", "1.0.10");
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(!result.value.comparable);
  assertEquals(result.value.newer, undefined);
  assertStringIncludes(result.value.reason, "release tag");
});

Deno.test("compareToPin - a blank pin or a non-release latest fails loudly", async () => {
  const blank = await compare("  ", "1.0.10");
  assert(!blank.ok);
  assertStringIncludes(blank.error.message, "pinned_ref");

  const latest = await compare("1.0.7", "latest");
  assert(!latest.ok);
  assertStringIncludes(latest.error.message, "latest");
});

/** `gh release view --json assets` output naming the assets given. */
function assetList(names: readonly string[]): string {
  return JSON.stringify({ assets: names.map((name) => ({ name })) });
}

/** The bytes a release with a manifest serves. */
const MANIFEST_TEXT = formatReleaseManifest({
  release: "1.0.8",
  tools: { claude: "2.0.76", gh: "2.62.0", deno: "2.5.4" },
});

/** A release and attestation service that verifies the staged artifact against
 * its recorded attestation and the supplied signer constraints. */
function attestedRelease(
  downloaded = MANIFEST_TEXT,
  signer = "stSoftwareAU/Vc/.github/workflows/release-tag.yml",
  attested = MANIFEST_TEXT,
  served = "1.0.8",
): ReleaseCheckDeps {
  const repo = "stSoftwareAU/Vc";
  const path = "/fake-tmp/tool-versions.json";
  const staged = new Map<string, string>();
  return {
    latestRelease: neverLooksUpTheNewest,
    resolveRepo: () => Promise.resolve({ ok: true, value: repo }),
    withTempFile: async <T>(
      contents: string,
      use: (path: string) => Promise<T>,
    ) => {
      staged.set(path, contents);
      try {
        return { ok: true, value: await use(path) };
      } finally {
        staged.delete(path);
      }
    },
    runGh: (args) => {
      const flag = (name: string) => {
        const index = args.indexOf(name);
        return index < 0 ? undefined : args[index + 1];
      };
      if (
        args[0] === "release" && args[2] === served &&
        flag("--repo") === repo
      ) {
        if (args[1] === "view" && flag("--json") === "assets") {
          return Promise.resolve(ghOk(assetList(["tool-versions.json"])));
        }
        if (
          args[1] === "download" &&
          flag("--pattern") === "tool-versions.json" &&
          flag("--output") === "-"
        ) {
          return Promise.resolve(ghOk(downloaded));
        }
      }
      if (args[0] === "attestation" && args[1] === "verify") {
        const verified = staged.get(args[2] ?? "") === attested &&
          flag("--repo") === repo &&
          flag("--signer-workflow") === signer &&
          flag("--source-ref") === "refs/heads/main" &&
          args.includes("--deny-self-hosted-runners");
        return Promise.resolve(
          verified ? ghOk("") : ghFailed("no matching build attestation"),
        );
      }
      return Promise.resolve(ghFailed("release or asset not found"));
    },
  };
}

Deno.test("releaseToolVersions - returns all three recorded versions", async () => {
  const result = await releaseToolVersions("1.0.8", attestedRelease());
  assert(result.ok, result.ok ? "" : result.error.message);
  assertEquals(result.value.kind, "manifest");
  assert(result.value.kind === "manifest");
  assertEquals(result.value.tools, {
    claude: "2.0.76",
    gh: "2.62.0",
    deno: "2.5.4",
  });
  assertEquals(result.value.tag, "1.0.8");
  assertEquals(result.value.provenance, { verified: true });
});

const SAME_TOOLS = { claude: "2.0.76", gh: "2.62.0", deno: "2.5.4" };

Deno.test("releaseToolVersions - a manifest naming a different release is refused even when attested", async () => {
  const OTHER = formatReleaseManifest({ release: "1.0.7", tools: SAME_TOOLS });
  const result = await releaseToolVersions(
    "1.0.8",
    attestedRelease(OTHER, undefined, OTHER),
  );
  assert(!result.ok);
  assertStringIncludes(result.error.message, "1.0.7");
  assertStringIncludes(result.error.message, "1.0.8");
  assertStringIncludes(result.error.message, "describes release 1.0.7");
});

Deno.test("releaseToolVersions - a v-prefixed manifest release matches the bare tag", async () => {
  const V = formatReleaseManifest({ release: "v1.0.8", tools: SAME_TOOLS });
  const result = await releaseToolVersions(
    "1.0.8",
    attestedRelease(V, undefined, V),
  );
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(result.value.kind === "manifest");
  assertEquals(result.value.tag, "1.0.8");
  assertEquals(result.value.tools, SAME_TOOLS);
  assertEquals(result.value.provenance, { verified: true });
});

Deno.test("releaseToolVersions - a v-prefixed tag matches a bare manifest release", async () => {
  const BARE = formatReleaseManifest({ release: "1.0.8", tools: SAME_TOOLS });
  const result = await releaseToolVersions(
    "v1.0.8",
    attestedRelease(BARE, undefined, BARE, "v1.0.8"),
  );
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(result.value.kind === "manifest");
  assertEquals(result.value.tag, "v1.0.8");
  assertEquals(result.value.tools, SAME_TOOLS);
  assertEquals(result.value.provenance, { verified: true });
});

Deno.test("releaseToolVersions - different artifact bytes or signer are unverified", async () => {
  const changed = formatReleaseManifest({
    release: "1.0.8",
    tools: { claude: "2.0.77", gh: "2.62.0", deno: "2.5.4" },
  });
  for (
    const [service, claude] of [
      [attestedRelease(changed), "2.0.77"],
      [
        attestedRelease(
          MANIFEST_TEXT,
          "stSoftwareAU/Vc/.github/workflows/other.yml",
        ),
        "2.0.76",
      ],
    ] as const
  ) {
    const result = await releaseToolVersions("1.0.8", service);
    assert(result.ok);
    assert(result.value.kind === "manifest");
    assertEquals(result.value.tools, {
      claude,
      gh: "2.62.0",
      deno: "2.5.4",
    });
    assert(!result.value.provenance.verified);
    assertStringIncludes(
      result.value.provenance.warning,
      "no matching build attestation",
    );
  }
});

/** Look up 1.0.8 with the verify call answered by `verify`. */
async function lookupWithVerify(verify: Result<SubprocessResult>) {
  const result = await releaseToolVersions(
    "1.0.8",
    sequenceDeps([
      ghOk(assetList(["tool-versions.json"])),
      ghOk(MANIFEST_TEXT),
      verify,
    ]),
  );
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(result.value.kind === "manifest");
  assertEquals(result.value.tools, {
    claude: "2.0.76",
    gh: "2.62.0",
    deno: "2.5.4",
  });
  return result.value;
}

Deno.test("releaseToolVersions - a failed attestation is a warning carrying the cause, not an error", async () => {
  const value = await lookupWithVerify(
    ghFailed(
      "Error creating Sigstore verifier: no valid Sigstore verifiers could be initialized",
    ),
  );
  assert(!value.provenance.verified);
  assertStringIncludes(value.provenance.warning, "1.0.8");
  assertStringIncludes(value.provenance.warning, "tool-versions.json");
  assertStringIncludes(
    value.provenance.warning,
    "no valid Sigstore verifiers could be initialized",
  );
});

Deno.test("releaseToolVersions - attestation missing (a release minted before #5677) is a warning, not an error", async () => {
  const value = await lookupWithVerify(ghFailed("gh: Not Found (HTTP 404)"));
  assertEquals(value.provenance.verified, false);
  assert(!value.provenance.verified);
  assertStringIncludes(
    value.provenance.warning,
    "has no verified build provenance",
  );
  assertStringIncludes(value.provenance.warning, "Not Found (HTTP 404)");
});

Deno.test("releaseToolVersions - an attestation timeout is a warning", async () => {
  const value = await lookupWithVerify(ghTimedOut());
  assert(!value.provenance.verified);
  assertStringIncludes(value.provenance.warning, "timed out");
});

Deno.test("releaseToolVersions - a staging failure is a warning and retains the tools", async () => {
  const base = attestedRelease();
  const result = await releaseToolVersions("1.0.8", {
    ...base,
    withTempFile: () =>
      Promise.resolve({
        ok: false,
        error: new Error("No space left on device"),
      }),
  });
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(result.value.kind === "manifest");
  assert(!result.value.provenance.verified);
  assertStringIncludes(result.value.provenance.warning, "No space left");
  assertStringIncludes(
    result.value.provenance.warning,
    "could not stage tool-versions.json for gh attestation verify",
  );
  assertEquals(result.value.tools, {
    claude: "2.0.76",
    gh: "2.62.0",
    deno: "2.5.4",
  });
});

Deno.test("releaseToolVersions - a throwing withTempFile does not throw out", async () => {
  const base = sequenceDeps([
    ghOk(assetList(["tool-versions.json"])),
    ghOk(MANIFEST_TEXT),
  ]);
  const result = await releaseToolVersions("1.0.8", {
    ...base,
    withTempFile: () => {
      throw new Error("temp dir exploded");
    },
  });
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(result.value.kind === "manifest");
  assert(!result.value.provenance.verified);
  assertStringIncludes(result.value.provenance.warning, "temp dir exploded");
});

Deno.test("createDefaultReleaseCheckDeps - withTempFile stages the file and removes it afterwards", async () => {
  const repoDir = await Deno.makeTempDir({ prefix: "release-check-test-" });
  try {
    const realDeps = createDefaultReleaseCheckDeps(repoDir);
    let seen = "";
    const result = await realDeps.withTempFile("abc", async (p) => {
      assertEquals(await Deno.readTextFile(p), "abc");
      assert(p.endsWith("/tool-versions.json"));
      seen = p;
      return p;
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(result.value, seen);
    const error = await Deno.stat(seen).then(() => null, (e) => e);
    assert(error instanceof Deno.errors.NotFound);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
});

Deno.test("releaseToolVersions - a release without the asset is a distinct no-manifest outcome", async () => {
  const result = await releaseToolVersions(
    "1.0.3",
    deps({ release: ghOk(assetList(["source.tar.gz"])) }),
  );
  assert(result.ok, result.ok ? "" : result.error.message);
  assert(result.value.kind === "no-manifest");
  assertEquals(result.value.tag, "1.0.3");
  assertStringIncludes(result.value.reason, "1.0.3");
  assertStringIncludes(result.value.reason, "tool-versions.json");
});

Deno.test("releaseToolVersions - a partial manifest is rejected naming the field", async () => {
  const result = await releaseToolVersions(
    "1.0.8",
    sequenceDeps([
      ghOk(assetList(["tool-versions.json"])),
      ghOk(
        JSON.stringify({
          release: "1.0.8",
          tools: { claude: "2.0.76", gh: "2.62.0" },
        }),
      ),
    ]),
  );
  assert(!result.ok);
  assertStringIncludes(result.error.message, "tools.deno");
});

Deno.test("releaseToolVersions - a malformed manifest is an error, not a partial read", async () => {
  const result = await releaseToolVersions(
    "1.0.8",
    sequenceDeps([
      ghOk(assetList(["tool-versions.json"])),
      ghOk("{ not json"),
    ]),
  );
  assert(!result.ok);
  assertStringIncludes(result.error.message, "tool-versions.json");
});

Deno.test("releaseToolVersions - a missing release is a failed Result naming the tag", async () => {
  const result = await releaseToolVersions(
    "9.9.9",
    deps({ release: ghFailed("release not found") }),
  );
  assert(!result.ok);
  assertStringIncludes(result.error.message, "9.9.9");
  assertStringIncludes(result.error.message, "release not found");
});

Deno.test("releaseToolVersions - a timed-out download is a failed Result", async () => {
  const result = await releaseToolVersions(
    "1.0.8",
    sequenceDeps([ghOk(assetList(["tool-versions.json"])), ghTimedOut()]),
  );
  assert(!result.ok);
  assertStringIncludes(result.error.message, "timed out");
});

Deno.test("releaseToolVersions - a tag outside the release series never reaches gh", async () => {
  const calls: string[][] = [];
  const result = await releaseToolVersions(
    "--repo=evil/repo",
    deps({ release: ghOk(assetList([])) }, { calls }),
  );
  assert(!result.ok);
  assertStringIncludes(result.error.message, "release tag");
  assertEquals(calls.length, 0);
});

/** Deps serving one canned `gh` response per call, in order. */
function sequenceDeps(
  responses: readonly Result<SubprocessResult>[],
  calls?: string[][],
  staged?: string[],
): ReleaseCheckDeps {
  let call = 0;
  return {
    latestRelease: neverLooksUpTheNewest,
    resolveRepo: () => Promise.resolve({ ok: true, value: "stSoftwareAU/Vc" }),
    withTempFile: fakeWithTempFile(staged),
    runGh: (args) => {
      calls?.push([...args]);
      const response = responses[call++];
      if (!response) throw new Error(`unexpected gh call ${call}`);
      return Promise.resolve(response);
    },
  };
}
