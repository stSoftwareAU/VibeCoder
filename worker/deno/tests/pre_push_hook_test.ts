/**
 * Tests for the pre-push hook installer and its end-to-end behaviour
 * (Issue #3394).
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { repoCiCargoChecks } from "../lib/ci_cargo_checks.ts";
import { posixSingleQuote } from "../lib/shell_quote.ts";
import {
  installPrePushHook,
  PRE_PUSH_HOOK_MARKER,
  renderPrePushHookScript,
} from "../lib/pre_push_hook.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";

async function run(
  cmd: string,
  args: string[],
  cwd: string,
  env?: Record<string, string>,
) {
  const out = await new Deno.Command(cmd, {
    args,
    cwd,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const d = new TextDecoder();
  return {
    code: out.code,
    stdout: d.decode(out.stdout),
    stderr: d.decode(out.stderr),
  };
}

/** Run a fixture git call shut off from the host's config and hooks (Issue #5309). */
function fixtureGit(cwd: string, args: string[]) {
  return run("git", [...NO_HOST_HOOKS_ARGS, ...args], cwd, NO_HOST_GIT_CONFIG);
}
Deno.test("renderPrePushHookScript: missing deno blocks the push", async () => {
  const dir = await Deno.makeTempDir({ prefix: "vibe-pp-hook-test-" });
  try {
    const script = renderPrePushHookScript({
      denoPath: `${dir}/no-such-deno`,
      modulePath: `${dir}/m.ts`,
      specPath: `${dir}/s.json`,
    });
    assert(script.includes(PRE_PUSH_HOOK_MARKER));
    await Deno.writeTextFile(`${dir}/hook`, script);
    const result = await run("bash", [`${dir}/hook`], dir);
    assertEquals(result.code, 1);
    assert(result.stderr.includes("[PRE_PUSH_BLOCKED]"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("installPrePushHook: appends to an existing GIT_CONFIG_COUNT", async () => {
  const result = await installPrePushHook({
    cwd: Deno.cwd(),
    baseEnv: {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "a.b",
      GIT_CONFIG_VALUE_0: "1",
      GIT_CONFIG_KEY_1: "c.d",
      GIT_CONFIG_VALUE_1: "2",
    },
    preFlightCommands: [],
  });
  assert(result.ok);
  try {
    assertEquals(result.value.env.GIT_CONFIG_COUNT, "3");
    assertEquals(result.value.env.GIT_CONFIG_KEY_2, "core.hooksPath");
    assertEquals(result.value.env.GIT_CONFIG_VALUE_2, result.value.hooksDir);
    assertEquals(result.value.env.GIT_CONFIG_KEY_0, "a.b");
  } finally {
    await result.value.cleanup();
  }
  const gone = await Deno.stat(result.value.dir).then(() => false, () => true);
  assert(gone);
});

Deno.test("pre-push hook uses its worker config and lock independently of the target checkout", async () => {
  const root = await Deno.makeTempDir({ prefix: "vibe_hook_lock_" });
  try {
    const worker = `${root}/worker`;
    const target = `${root}/target`;
    await Deno.mkdir(`${worker}/lib`, { recursive: true });
    await Deno.mkdir(target);
    await Deno.writeTextFile(
      `${worker}/deno.json`,
      JSON.stringify({
        imports: { "gate-value": "./value.ts" },
        lock: "./alternative.lock",
      }),
    );
    await Deno.writeTextFile(`${worker}/deno.lock`, '{"version":"5"}\n');
    await Deno.writeTextFile(`${worker}/alternative.lock`, '{"version":"5"}\n');
    await Deno.writeTextFile(
      `${worker}/value.ts`,
      'export default "worker gate";',
    );
    await Deno.writeTextFile(
      `${worker}/lib/gate.ts`,
      'import value from "gate-value"; console.log(value);',
    );
    await Deno.writeTextFile(`${root}/spec.json`, "{}");
    await Deno.writeTextFile(
      `${target}/deno.json`,
      JSON.stringify({ imports: { "gate-value": "./hostile.ts" } }),
    );
    await Deno.writeTextFile(
      `${target}/hostile.ts`,
      'throw new Error("target config reached the worker hook");',
    );
    const hook = `${root}/hook`;
    await Deno.writeTextFile(
      hook,
      renderPrePushHookScript({
        denoPath: Deno.execPath(),
        modulePath: `${worker}/lib/gate.ts`,
        specPath: `${root}/spec.json`,
      }),
    );
    const allowed = await run("bash", [hook], target);
    assertEquals(allowed.code, 0, allowed.stderr);
    assertEquals(allowed.stdout.trim(), "worker gate");

    await Deno.writeTextFile(
      `${worker}/deno.lock`,
      JSON.stringify({
        version: "5",
        workspace: { dependencies: ["jsr:@std/assert@^1.0.18"] },
      }),
    );
    const staleLock = await run("bash", [hook], target);
    assertEquals(staleLock.code, 1);
    assertStringIncludes(staleLock.stderr, "lockfile is out of date");
    assertEquals(staleLock.stdout, "");

    await Deno.remove(`${worker}/deno.lock`);
    const missingLock = await run("bash", [hook], target);
    assertEquals(missingLock.code, 1);
    assertStringIncludes(missingLock.stderr, "worker Deno lock is missing");
    assertEquals(missingLock.stdout, "");

    await Deno.writeTextFile(`${worker}/deno.lock`, '{"version":"5"}\n');
    await Deno.remove(`${worker}/deno.json`);
    const missingConfig = await run("bash", [hook], target);
    assertEquals(missingConfig.code, 1);
    assertStringIncludes(missingConfig.stderr, "worker Deno config is missing");
    assertEquals(missingConfig.stdout, "");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("installPrePushHook: invalid GIT_CONFIG_COUNT is an error", async () => {
  for (const bad of ["abc", "-1", "1.5", ""]) {
    const result = await installPrePushHook({
      cwd: Deno.cwd(),
      baseEnv: { GIT_CONFIG_COUNT: bad },
      preFlightCommands: [],
    });
    assert(!result.ok, `expected error for ${JSON.stringify(bad)}`);
  }
});

Deno.test('installPrePushHook: writes compareRef into the spec, "" included, and omits it when unset', async () => {
  for (const compareRef of ["origin/main", "", undefined]) {
    const result = await installPrePushHook({
      cwd: Deno.cwd(),
      baseEnv: {},
      preFlightCommands: [],
      ...(compareRef === undefined ? {} : { compareRef }),
    });
    assert(result.ok);
    try {
      const spec = JSON.parse(
        await Deno.readTextFile(`${result.value.dir}/pre-push-spec.json`),
      );
      assertEquals(spec.compareRef, compareRef);
      assertEquals("compareRef" in spec, compareRef !== undefined);
    } finally {
      await result.value.cleanup();
    }
  }
});

Deno.test("installPrePushHook: writes ciCargo into the spec", async () => {
  const scan = {
    checks: [{
      kind: "clippy" as const,
      workingDirectory: ".",
      argv: ["cargo", "clippy", "--all-targets"],
      env: {},
      source: ".github/workflows/ci.yml",
    }],
    unverifiable: ["ci.yml: the workflow cannot be reproduced"],
  };
  const result = await installPrePushHook({
    cwd: Deno.cwd(),
    baseEnv: {},
    preFlightCommands: [],
    ciCargo: scan,
  });
  assert(result.ok);
  try {
    const spec = JSON.parse(
      await Deno.readTextFile(`${result.value.dir}/pre-push-spec.json`),
    );
    assertEquals(spec.ciCargo, scan);
  } finally {
    await result.value.cleanup();
  }
});

// ---- Integration: real git push through the hook ---------------------------

const GIT_ID = ["-c", "user.email=t@e", "-c", "user.name=t"];

interface PushFixture {
  root: string;
  clone: string;
  remote: string;
}

async function makeFixture(): Promise<PushFixture> {
  const root = await Deno.makeTempDir({ prefix: "vibe-pp-int-" });
  const remote = `${root}/remote.git`;
  const clone = `${root}/clone`;
  await fixtureGit(root, ["init", "-q", "--bare", "-b", "main", remote]);
  await fixtureGit(root, ["clone", "-q", remote, clone]);
  return { root, clone, remote };
}

async function commitAll(clone: string, message: string) {
  await fixtureGit(clone, ["add", "-A"]);
  const r = await fixtureGit(clone, [...GIT_ID, "commit", "-qm", message]);
  assertEquals(r.code, 0, r.stderr);
}

async function remoteHead(remote: string): Promise<string> {
  const r = await fixtureGit(remote, ["rev-parse", "-q", "--verify", "main"]);
  return r.code === 0 ? r.stdout.trim() : "";
}

async function hookEnv(
  fx: PushFixture,
  preFlightCommands: string[],
): Promise<{ env: Record<string, string>; cleanup: () => Promise<void> }> {
  const hook = await installPrePushHook({
    cwd: fx.clone,
    baseEnv: { ...Deno.env.toObject(), ...NO_HOST_GIT_CONFIG },
    preFlightCommands,
  });
  assert(hook.ok);
  return { env: hook.value.env, cleanup: hook.value.cleanup };
}

Deno.test("integration: agent push is blocked by a failing pre-flight, allowed by a passing one", async () => {
  const fx = await makeFixture();
  const failing = await hookEnv(fx, ["false"]);
  const passing = await hookEnv(fx, ["true"]);
  try {
    await Deno.writeTextFile(`${fx.clone}/a.txt`, "x\n");
    await commitAll(fx.clone, "one");

    const blocked = await run(
      "git",
      ["push", "-q", "origin", "HEAD:main"],
      fx.clone,
      failing.env,
    );
    assert(blocked.code !== 0);
    assert(blocked.stderr.includes("[PRE_PUSH_BLOCKED]"), blocked.stderr);
    assertEquals(await remoteHead(fx.remote), "");

    const allowed = await run(
      "git",
      ["push", "-q", "origin", "HEAD:main"],
      fx.clone,
      passing.env,
    );
    assertEquals(allowed.code, 0, allowed.stderr);
    assert((await remoteHead(fx.remote)) !== "");
  } finally {
    await failing.cleanup();
    await passing.cleanup();
    await Deno.remove(fx.root, { recursive: true });
  }
});

const STUB_MARKDOWNLINT = `#!/bin/bash
if [ "\${1:-}" = "--help" ]; then exit 0; fi
status=0
for f in "$@"; do
  if grep -Eq '^#+[^# ]' "$f"; then
    echo "$f:1:1 error MD018/no-missing-space-atx No space after hash on atx style heading"
    status=1
  fi
done
exit $status
`;

Deno.test("integration: doc-only push is blocked by markdownlint, fixed content accepted", async () => {
  const fx = await makeFixture();
  const hook = await hookEnv(fx, []);
  try {
    await Deno.writeTextFile(`${fx.clone}/.gitignore`, "node_modules/\n");
    await Deno.writeTextFile(`${fx.clone}/.markdownlint-cli2.jsonc`, "{}\n");
    await commitAll(fx.clone, "init");
    const base = await run(
      "git",
      ["push", "-q", "origin", "HEAD:main"],
      fx.clone,
      hook.env,
    );
    assertEquals(base.code, 0, base.stderr);

    const bin = `${fx.clone}/node_modules/.bin`;
    await Deno.mkdir(bin, { recursive: true });
    await writeExecutableScript(`${bin}/markdownlint-cli2`, STUB_MARKDOWNLINT);

    await Deno.writeTextFile(`${fx.clone}/README.md`, "#Bad\n");
    await commitAll(fx.clone, "docs");
    const before = await remoteHead(fx.remote);
    const blocked = await run(
      "git",
      ["push", "-q", "origin", "HEAD:main"],
      fx.clone,
      hook.env,
    );
    assert(blocked.code !== 0);
    assert(blocked.stderr.includes("[PRE_PUSH_BLOCKED]"), blocked.stderr);
    assertEquals(await remoteHead(fx.remote), before);

    await Deno.writeTextFile(`${fx.clone}/README.md`, "# Good\n");
    await commitAll(fx.clone, "fix docs");
    const allowed = await run(
      "git",
      ["push", "-q", "origin", "HEAD:main"],
      fx.clone,
      hook.env,
    );
    assertEquals(allowed.code, 0, allowed.stderr);
    assert((await remoteHead(fx.remote)) !== before);
  } finally {
    await hook.cleanup();
    await Deno.remove(fx.root, { recursive: true });
  }
});

// ---- Integration: the repo CI's cargo checks on the agent's own push -------
// (Issue #4630 review). A fake `cargo` on PATH stands in for the toolchain: it
// answers `--version` probes, and fails a `clippy` run whenever `src/lib.rs` in
// its working directory holds the word BAD, with the diagnostic clippy prints.

const FAKE_CARGO = `#!/bin/bash
for arg in "$@"; do
  if [ "$arg" = "--version" ]; then echo "cargo 1.80.0"; exit 0; fi
done
for arg in "$@"; do
  if [ "$arg" = "clippy" ] && [ -f src/lib.rs ] && grep -q BAD src/lib.rs; then
    printf 'error: this lint is denied\\n  --> src/lib.rs:1:1\\n  = note: \`-D clippy::assert_is_empty\` implied by \`-D warnings\`\\n' >&2
    exit 101
  fi
done
exit 0
`;

const CLIPPY_SCAN = {
  checks: [{
    kind: "clippy" as const,
    workingDirectory: ".",
    argv: ["cargo", "clippy", "--all-targets", "--", "-D", "warnings"],
    env: {},
    source: ".github/workflows/ci.yml",
  }],
  unverifiable: [] as string[],
};

/** An agent hook env with the fake cargo first on PATH, built from the checkout's own gate module. */
async function cargoHookEnv(
  fx: PushFixture,
  spec: { ciCargo?: typeof CLIPPY_SCAN; compareRef?: string },
): Promise<{ env: Record<string, string>; cleanup: () => Promise<void> }> {
  const bin = `${fx.root}/bin`;
  await Deno.mkdir(bin, { recursive: true });
  await writeExecutableScript(`${bin}/cargo`, FAKE_CARGO);
  const base = Deno.env.toObject();
  const hook = await installPrePushHook({
    cwd: fx.clone,
    baseEnv: {
      ...base,
      ...NO_HOST_GIT_CONFIG,
      PATH: `${bin}:${base.PATH ?? ""}`,
    },
    preFlightCommands: [],
    modulePath: new URL("../lib/pre_push_gate_cli.ts", import.meta.url)
      .pathname,
    ...spec,
  });
  assert(hook.ok);
  return { env: hook.value.env, cleanup: hook.value.cleanup };
}

/** Commits `src/lib.rs` (and a manifest) with `source`, as one commit. */
async function commitRust(fx: PushFixture, source: string, message: string) {
  await Deno.mkdir(`${fx.clone}/src`, { recursive: true });
  await Deno.writeTextFile(`${fx.clone}/Cargo.toml`, '[package]\nname = "d"\n');
  await Deno.writeTextFile(`${fx.clone}/src/lib.rs`, source);
  await commitAll(fx.clone, message);
}

const push = (fx: PushFixture, env: Record<string, string>) =>
  run("git", ["push", "-q", "origin", "HEAD:main"], fx.clone, env);

Deno.test("integration: dependency pushes use their own workflow, pre-flight and base (Issue #5999)", async () => {
  const claim = await makeFixture();
  const dep = await makeFixture();
  let hook: Awaited<ReturnType<typeof installPrePushHook>> | undefined;
  try {
    for (
      const [fx, command] of [
        [claim, "cargo clippy --features $UNRESOLVED"],
        [
          dep,
          "cargo clippy --all-targets --features dependency -- -D warnings",
        ],
      ] as const
    ) {
      await Deno.mkdir(`${fx.clone}/.github/workflows`, { recursive: true });
      await Deno.writeTextFile(
        `${fx.clone}/.github/workflows/ci.yml`,
        `on: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${command}\n`,
      );
      await Deno.writeTextFile(
        `${fx.clone}/${fx === claim ? "claim" : "dep"}.txt`,
        "present\n",
      );
      await commitRust(fx, "pub fn f() {} // BAD\n", "base");
    }
    await Deno.writeTextFile(
      `${claim.clone}/Cargo.toml`,
      '[package]\nname = "claim"\n[dependencies]\ncore = { git = "https://github.com/stSoftwareAU/core.git" }\n',
    );
    await commitAll(claim.clone, "declares dependency");
    assertEquals(
      (await fixtureGit(claim.clone, ["push", "-q", "origin", "HEAD:main"]))
        .code,
      0,
    );
    assertEquals(
      (await fixtureGit(dep.clone, ["push", "-q", "origin", "HEAD:stable"]))
        .code,
      0,
    );
    assertEquals(
      (await fixtureGit(dep.clone, ["remote", "set-head", "origin", "stable"]))
        .code,
      0,
    );
    // Keep the transport local while the checkout identifies its GitHub repo.
    assertEquals(
      (await fixtureGit(dep.clone, [
        "remote",
        "set-url",
        "--push",
        "origin",
        dep.remote,
      ])).code,
      0,
    );

    assertEquals(
      (await fixtureGit(dep.clone, [
        "config",
        `url.${dep.remote}.insteadOf`,
        "https://github.com/stSoftwareAU/core.git",
      ])).code,
      0,
    );
    assertEquals(
      (await fixtureGit(dep.clone, [
        "remote",
        "set-url",
        "origin",
        "https://github.com/stSoftwareAU/core.git",
      ])).code,
      0,
    );

    const bin = `${claim.root}/bin`;
    await Deno.mkdir(bin);
    await writeExecutableScript(`${bin}/cargo`, FAKE_CARGO);
    // Mirrors gh's raw Contents response, from the claiming default branch.
    await writeExecutableScript(
      `${bin}/gh`,
      `#!/bin/bash
if [ "$1" = api ] && [ "$2" = repos/stSoftwareAU/claim/contents/Cargo.toml ]; then
  exec git --git-dir=${posixSingleQuote(claim.remote)} show main:Cargo.toml
fi
echo 'Not Found (HTTP 404)' >&2
exit 1
`,
    );
    const scan = await repoCiCargoChecks(claim.clone, [
      ".github/workflows/ci.yml",
    ]);
    assertStringIncludes(scan.unverifiable.join(""), "ci.yml");
    hook = await installPrePushHook({
      baseEnv: {
        ...Deno.env.toObject(),
        ...NO_HOST_GIT_CONFIG,
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      },
      preFlightCommands: ["test -f claim.txt"],
      ciCargo: scan,
      compareRef: "origin/main",
      modulePath:
        new URL("../lib/pre_push_gate_cli.ts", import.meta.url).pathname,
      ...{
        cwd: claim.clone,
        repository: "stSoftwareAU/claim",
        preFlightByRepo: { "stSoftwareAU/core": ["test -f dep.txt"] },
      },
    });
    assert(hook.ok);
    await commitRust(
      dep,
      "pub fn f() {} // BAD\npub fn g() {}\n",
      "repair inherits lint",
    );
    const dependencyPush = () =>
      run(
        "git",
        ["push", "-q", "origin", "HEAD:feature"],
        dep.clone,
        hook!.ok ? hook!.value.env : {},
      );
    const allowed = await dependencyPush();
    assertEquals(allowed.code, 0, allowed.stderr);
    assertStringIncludes(allowed.stderr, "[PRE_PUSH_WARNING]");
    const before = await fixtureGit(dep.remote, ["rev-parse", "feature"]);
    const head = await fixtureGit(dep.clone, ["rev-parse", "HEAD"]);
    assertEquals(before.stdout, head.stdout, "dependency push landed");

    await Deno.remove(`${dep.clone}/dep.txt`);
    await commitRust(dep, "pub fn f() {}\n", "clean lint, broken pre-flight");
    const preFlightBlocked = await dependencyPush();
    assert(preFlightBlocked.code !== 0, preFlightBlocked.stderr);
    assertStringIncludes(preFlightBlocked.stderr, "test -f dep.txt");
    assertEquals(
      (await fixtureGit(dep.remote, ["rev-parse", "feature"])).stdout,
      before.stdout,
    );

    await Deno.writeTextFile(`${dep.clone}/dep.txt`, "present\n");
    await commitAll(dep.clone, "restore pre-flight");
    const restored = await dependencyPush();
    assertEquals(restored.code, 0, restored.stderr);

    // A new failure on a green dependency base must still be refused.
    assertEquals(
      (await fixtureGit(dep.clone, ["push", "-q", "origin", "HEAD:stable"]))
        .code,
      0,
    );
    const green = await fixtureGit(dep.remote, ["rev-parse", "feature"]);
    await commitRust(dep, "pub fn f() {} // BAD\n", "introduces lint");
    const lintBlocked = await dependencyPush();
    assert(lintBlocked.code !== 0, lintBlocked.stderr);
    assertStringIncludes(lintBlocked.stderr, "this lint is denied");
    assertEquals(
      (await fixtureGit(dep.remote, ["rev-parse", "feature"])).stdout,
      green.stdout,
    );

    await commitRust(dep, "pub fn f() {}\n", "repair lint");
    await Deno.writeTextFile(
      `${dep.clone}/.github/workflows/ci.yml`,
      "on: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cargo clippy --features $UNKNOWN\n",
    );
    await commitAll(dep.clone, "unverifiable dependency workflow");
    const unverifiable = await dependencyPush();
    assert(unverifiable.code !== 0, unverifiable.stderr);
    assertStringIncludes(
      unverifiable.stderr,
      "CI's cargo checks cannot be reproduced locally",
    );
    assertStringIncludes(unverifiable.stderr, "$UNKNOWN");
    assertEquals(
      (await fixtureGit(dep.remote, ["rev-parse", "feature"])).stdout,
      green.stdout,
    );

    await Deno.writeTextFile(
      `${dep.clone}/.github/workflows/ci.yml`,
      "on: pull_request\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: cargo clippy --all-targets --features dependency -- -D warnings\n",
    );
    await commitAll(dep.clone, "restore verifiable workflow");
    await Deno.rename(`${bin}/gh`, `${bin}/gh.allowed`);
    await writeExecutableScript(
      `${bin}/gh`,
      "#!/bin/bash\necho 'Not Found (HTTP 404)' >&2\nexit 1\n",
    );
    const lookupBlocked = await dependencyPush();
    assert(lookupBlocked.code !== 0, lookupBlocked.stderr);
    assertStringIncludes(
      lookupBlocked.stderr,
      "dependency pre-push lookup refused",
    );
    assertStringIncludes(
      lookupBlocked.stderr,
      "no dependency manifest could be read",
    );
    assertEquals(
      (await fixtureGit(dep.remote, ["rev-parse", "feature"])).stdout,
      green.stdout,
    );
    await Deno.remove(`${bin}/gh`);
    await Deno.rename(`${bin}/gh.allowed`, `${bin}/gh`);
    const lookupRecovered = await dependencyPush();
    assertEquals(lookupRecovered.code, 0, lookupRecovered.stderr);

    await commitRust(claim, "pub fn f() {}\n", "claim still unverifiable");
    const claimBlocked = await push(claim, hook.value.env);
    assert(claimBlocked.code !== 0, claimBlocked.stderr);
    assertStringIncludes(
      claimBlocked.stderr,
      "CI's cargo checks cannot be reproduced locally",
    );
  } finally {
    if (hook?.ok) await hook.value.cleanup();
    await Deno.remove(claim.root, { recursive: true });
    await Deno.remove(dep.root, { recursive: true });
  }
});

Deno.test("integration: an agent's self-pushed Rust change that fails CI clippy is refused; the same push with clippy passing is accepted", async () => {
  const fx = await makeFixture();
  const hook = await cargoHookEnv(fx, { ciCargo: CLIPPY_SCAN });
  try {
    await commitRust(fx, "pub fn f() {} // BAD\n", "bad");
    const blocked = await push(fx, hook.env);
    assert(blocked.code !== 0);
    assert(blocked.stderr.includes("[PRE_PUSH_BLOCKED]"), blocked.stderr);
    assert(blocked.stderr.includes("this lint is denied"), blocked.stderr);
    assertEquals(await remoteHead(fx.remote), "");

    await commitRust(fx, "pub fn f() {}\n", "fixed");
    const allowed = await push(fx, hook.env);
    assertEquals(allowed.code, 0, allowed.stderr);
    assert((await remoteHead(fx.remote)) !== "");
  } finally {
    await hook.cleanup();
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test("integration: a hook spec with no ciCargo runs no CI clippy, so the same failing Rust push is accepted", async () => {
  const fx = await makeFixture();
  const hook = await cargoHookEnv(fx, {});
  try {
    await commitRust(fx, "pub fn f() {} // BAD\n", "bad");
    const allowed = await push(fx, hook.env);
    assertEquals(allowed.code, 0, allowed.stderr);
  } finally {
    await hook.cleanup();
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test("integration: a CI scan the worker could not produce refuses a Rust push as infrastructure, and lets a doc push through", async () => {
  const fx = await makeFixture();
  const reason =
    "the worker could not scan the CI workflows before the agent ran: git ls-files exited 128";
  const hook = await cargoHookEnv(fx, {
    ciCargo: { checks: [], unverifiable: [reason] },
  });
  try {
    await commitRust(fx, "pub fn f() {}\n", "rust");
    const blocked = await push(fx, hook.env);
    assert(blocked.code !== 0);
    assert(
      blocked.stderr.includes(
        `CI's cargo checks cannot be reproduced locally: ${reason}`,
      ),
      blocked.stderr,
    );
    assertEquals(await remoteHead(fx.remote), "");

    // Positive control: the refusal is the unverifiable scan, not the push.
    // The docs commit replaces the unpushed Rust commit so the pushed range
    // touches no Rust path (Issue #5169).
    const unborn = await fixtureGit(fx.clone, ["update-ref", "-d", "HEAD"]);
    assertEquals(unborn.code, 0, unborn.stderr);
    await Deno.remove(`${fx.clone}/src`, { recursive: true });
    await Deno.remove(`${fx.clone}/Cargo.toml`);
    await Deno.writeTextFile(`${fx.clone}/notes.txt`, "x\n");
    await commitAll(fx.clone, "notes only");
    const allowed = await push(fx, hook.env);
    assertEquals(allowed.code, 0, allowed.stderr);
  } finally {
    await hook.cleanup();
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test("integration: the hook compares a failing CI clippy against the PR base (compareRef)", async () => {
  // Base already red: a repair that leaves it red is not blamed.
  const same = await makeFixture();
  const sameHook = await cargoHookEnv(same, {
    ciCargo: CLIPPY_SCAN,
    compareRef: "origin/main",
  });
  try {
    await commitRust(same, "pub fn f() {} // BAD\n", "base is red");
    const seed = await fixtureGit(same.clone, [
      "push",
      "-q",
      "origin",
      "HEAD:main",
    ]);
    assertEquals(seed.code, 0, seed.stderr);
    await commitRust(same, "pub fn f() {} // BAD\npub fn g() {}\n", "repair");
    const allowed = await push(same, sameHook.env);
    assertEquals(allowed.code, 0, allowed.stderr);
    assert(
      allowed.stderr.includes("[PRE_PUSH_WARNING]"),
      `the base-only failure is logged: ${allowed.stderr}`,
    );
  } finally {
    await sameHook.cleanup();
    await Deno.remove(same.root, { recursive: true });
  }

  // Base green, the push breaks it: a verdict on the push (positive control for
  // the comparison above: only the base's state differs).
  const fresh = await makeFixture();
  const freshHook = await cargoHookEnv(fresh, {
    ciCargo: CLIPPY_SCAN,
    compareRef: "origin/main",
  });
  try {
    await commitRust(fresh, "pub fn f() {}\n", "base is green");
    const seed = await fixtureGit(fresh.clone, [
      "push",
      "-q",
      "origin",
      "HEAD:main",
    ]);
    assertEquals(seed.code, 0, seed.stderr);
    await commitRust(fresh, "pub fn f() {} // BAD\n", "repair breaks it");
    const blocked = await push(fresh, freshHook.env);
    assert(blocked.code !== 0);
    assert(blocked.stderr.includes("this lint is denied"), blocked.stderr);
  } finally {
    await freshHook.cleanup();
    await Deno.remove(fresh.root, { recursive: true });
  }
});

Deno.test('integration: an unknown PR base (compareRef "") makes a failing CI clippy infrastructure, not a verdict', async () => {
  const fx = await makeFixture();
  const hook = await cargoHookEnv(fx, { ciCargo: CLIPPY_SCAN, compareRef: "" });
  try {
    await commitRust(fx, "pub fn f() {} // BAD\n", "bad");
    const blocked = await push(fx, hook.env);
    assert(blocked.code !== 0);
    assert(
      blocked.stderr.includes(
        "Could not compare the failed CI cargo check against the PR base",
      ),
      blocked.stderr,
    );
    // The head's diagnostics are retained, labelled as an unavailable comparison.
    assert(
      blocked.stderr.includes("Head diagnostics (comparison unavailable):"),
      blocked.stderr,
    );
    assert(blocked.stderr.includes("this lint is denied"), blocked.stderr);
  } finally {
    await hook.cleanup();
    await Deno.remove(fx.root, { recursive: true });
  }
});

// ---- Integration: the `deno test` baseline on the agent's own push ---------
// (PR #5034 review). A fake `deno` first on PATH stands in for the gate's
// `deno task test:unit` (the hook itself runs the real Deno by absolute path):
// it fails `foo works` whenever `marker.txt` in the checkout it runs in says
// `red`, so a run at the fork commit answers by the fork's own content.

const FAKE_DENO = `#!/bin/bash
if [ "\${1:-}" = "task" ] && [ "\${2:-}" = "test:unit" ]; then
  if grep -q red marker.txt 2>/dev/null; then
    printf 'FAILURES\\n\\nfoo works => ./tests/foo_test.ts:3:6\\n\\nFAILED | 0 passed | 1 failed\\n'
    exit 1
  fi
  echo "ok | 1 passed | 0 failed"
fi
exit 0
`;

/** An agent hook env with the fake `deno` first on PATH. */
async function denoTestHookEnv(
  fx: PushFixture,
  spec: { compareRef?: string },
): Promise<{ env: Record<string, string>; cleanup: () => Promise<void> }> {
  const bin = `${fx.root}/bin`;
  await Deno.mkdir(bin, { recursive: true });
  await writeExecutableScript(`${bin}/deno`, FAKE_DENO);
  const base = Deno.env.toObject();
  const hook = await installPrePushHook({
    cwd: fx.clone,
    baseEnv: {
      ...base,
      ...NO_HOST_GIT_CONFIG,
      PATH: `${bin}:${base.PATH ?? ""}`,
    },
    preFlightCommands: [],
    modulePath: new URL("../lib/pre_push_gate_cli.ts", import.meta.url)
      .pathname,
    ...spec,
  });
  assert(hook.ok);
  return { env: hook.value.env, cleanup: hook.value.cleanup };
}

/**
 * Seeds `main` (pushed with no hook) with a deno root whose `test:unit` task
 * the gate runs, `lib/foo.ts`, its test and `marker.txt` = `baseMarker`. Then
 * a previous PR head, red, is pushed to `pr` with no hook, and a repair that
 * changes `lib/foo.ts` and leaves `marker.txt` red is committed on top. A
 * baseline at the PR's previous head would be red too, so only a baseline at
 * `main` tells a repair that left the test red from one that inherited it.
 */
async function seedUnitTestPush(
  fx: PushFixture,
  baseMarker: string,
): Promise<void> {
  await Deno.mkdir(`${fx.clone}/lib`, { recursive: true });
  await Deno.mkdir(`${fx.clone}/tests`, { recursive: true });
  await Deno.writeTextFile(
    `${fx.clone}/deno.json`,
    JSON.stringify({ tasks: { "test:unit": "true" } }),
  );
  await Deno.writeTextFile(`${fx.clone}/lib/foo.ts`, "export const foo = 1;\n");
  await Deno.writeTextFile(`${fx.clone}/tests/foo_test.ts`, "export {};\n");
  await Deno.writeTextFile(`${fx.clone}/marker.txt`, `${baseMarker}\n`);
  await commitAll(fx.clone, "base");
  const seed = await fixtureGit(fx.clone, [
    "push",
    "-q",
    "origin",
    "HEAD:main",
  ]);
  assertEquals(seed.code, 0, seed.stderr);
  await Deno.writeTextFile(`${fx.clone}/marker.txt`, "red\n");
  await Deno.writeTextFile(`${fx.clone}/previous.txt`, "previous head\n");
  await commitAll(fx.clone, "previous PR head");
  const previous = await fixtureGit(fx.clone, [
    "push",
    "-q",
    "origin",
    "HEAD:pr",
  ]);
  assertEquals(previous.code, 0, previous.stderr);
  await Deno.writeTextFile(`${fx.clone}/lib/foo.ts`, "export const foo = 2;\n");
  await commitAll(fx.clone, "repair");
}

const pushPr = (fx: PushFixture, env: Record<string, string>) =>
  run("git", ["push", "-q", "origin", "HEAD:pr"], fx.clone, env);

async function remotePr(remote: string): Promise<string> {
  const r = await fixtureGit(remote, ["rev-parse", "-q", "--verify", "pr"]);
  return r.code === 0 ? r.stdout.trim() : "";
}

/** Worktrees git still lists for the clone, the main one included. */
async function worktreeCount(clone: string): Promise<number> {
  const listed = await fixtureGit(clone, ["worktree", "list"]);
  return listed.stdout.trim().split("\n").length;
}

for (
  const [label, setUp] of [
    [
      "the checkout's default branch (origin/HEAD)",
      async (fx: PushFixture) => {
        const set = await fixtureGit(fx.clone, [
          "remote",
          "set-head",
          "origin",
          "main",
        ]);
        assertEquals(set.code, 0, set.stderr);
        return {};
      },
    ],
    [
      "the PR base the worker wrote into the spec (compareRef)",
      (_fx: PushFixture) => Promise.resolve({ compareRef: "origin/main" }),
    ],
  ] as const
) {
  Deno.test(`integration: through the installed hook, a unit test red at the base is a warning; one green at the base and red after the repair blocks, naming the test — baseline from ${label} (PR #5034 review)`, async () => {
    // Red at both: the agent's push goes through with the warning.
    const both = await makeFixture();
    let hook = await denoTestHookEnv(both, {});
    try {
      await seedUnitTestPush(both, "red");
      const spec = await setUp(both);
      await hook.cleanup();
      hook = await denoTestHookEnv(both, spec);
      const before = await remotePr(both.remote);
      const allowed = await pushPr(both, hook.env);
      assertEquals(allowed.code, 0, allowed.stderr);
      assertStringIncludes(allowed.stderr, "[PRE_PUSH_WARNING] deno test");
      assertStringIncludes(allowed.stderr, "foo works");
      assert((await remotePr(both.remote)) !== before, "the push landed");
      assertEquals(await worktreeCount(both.clone), 1, "no checkout is left");
    } finally {
      await hook.cleanup();
      await Deno.remove(both.root, { recursive: true });
    }

    // Red at the head and the PR's previous head, green at the base: the
    // repair left it red, so the push is refused and stderr names the test.
    const fresh = await makeFixture();
    let freshHook = await denoTestHookEnv(fresh, {});
    try {
      await seedUnitTestPush(fresh, "green");
      const spec = await setUp(fresh);
      await freshHook.cleanup();
      freshHook = await denoTestHookEnv(fresh, spec);
      const before = await remotePr(fresh.remote);
      const blocked = await pushPr(fresh, freshHook.env);
      assert(blocked.code !== 0, blocked.stderr);
      assertStringIncludes(blocked.stderr, "[PRE_PUSH_BLOCKED]");
      assertStringIncludes(blocked.stderr, "foo works");
      assertEquals(await remotePr(fresh.remote), before);
      assertEquals(await worktreeCount(fresh.clone), 1, "no checkout is left");
    } finally {
      await freshHook.cleanup();
      await Deno.remove(fresh.root, { recursive: true });
    }
  });
}

Deno.test("integration: a test fixture's push to a local bare remote passes the agent hook; the claimed checkout's failing push is still refused (Issue #6301)", async () => {
  // The claimed checkout, whose hook environment every child inherits.
  const owner = await makeFixture();
  const failing = await hookEnv(owner, ["false"]);
  // A product test's throwaway repository with a bare remote as its origin.
  const fixture = await makeFixture();
  try {
    await Deno.writeTextFile(`${fixture.clone}/a.txt`, "x\n");
    await commitAll(fixture.clone, "fixture");
    const local = await run(
      "git",
      ["push", "-q", "origin", "HEAD:main"],
      fixture.clone,
      failing.env,
    );
    assertEquals(local.code, 0, local.stderr);
    assert((await remoteHead(fixture.remote)) !== "");

    // A network destination is refused before any lookup (git reaches the
    // remote before the hook runs, so pre_push_gate_cli_test covers it).

    // The claimed checkout keeps its checks, even to a local remote.
    await Deno.writeTextFile(`${owner.clone}/a.txt`, "x\n");
    await commitAll(owner.clone, "owner");
    const claimed = await run(
      "git",
      ["push", "-q", "origin", "HEAD:main"],
      owner.clone,
      failing.env,
    );
    assert(claimed.code !== 0);
    assertStringIncludes(claimed.stderr, "[PRE_PUSH_BLOCKED]");
    assertEquals(await remoteHead(owner.remote), "");
  } finally {
    await failing.cleanup();
    await Deno.remove(owner.root, { recursive: true });
    await Deno.remove(fixture.root, { recursive: true });
  }
});
