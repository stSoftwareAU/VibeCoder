/**
 * Behaviour tests for the container apt pin check (Issue #6279).
 *
 * Twice (#5448, then 2026-12-23) the image's pinned `sudo=${SUDO_VERSION}`
 * left the Debian mirror and every `container-build` job failed, found only
 * by CI on feature PRs. The check dry-runs each exact pin in its image.
 *
 * Covered:
 *   - the real Containerfile's pins are found, with their image resolved
 *     through build arguments and stage aliases;
 *   - an unpinned apt package or an unknown build argument fails the parse
 *     (pins stay exact), unless the pre-push gate's `allowUnpinned` is set;
 *   - apt's "not found" and "unable to locate" lines name the missing pins;
 *     lists that could not be fetched are `unreachable`, never `ok`;
 *   - the pins reach apt as arguments, never inside the script text;
 *   - the real dry run, against a local fixture repository, reports a version
 *     the machine has installed but the repository lacks as missing;
 *   - the mirror hosts are on the worker's default egress allowlist;
 *   - the command files one refresh issue, leaves an open one the Actions bot
 *     filed, and ignores a same-titled issue anyone else opened;
 *   - the pre-push stage blocks a push whose pin is gone, warns where it
 *     cannot check, and runs through `runPrePushGate` for a pushed
 *     Containerfile.
 *
 * Australian English spelling throughout.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  APT_LISTS_UNREACHABLE_EXIT,
  APT_MIRROR_HOSTS,
  APT_PIN_CHECK_SCRIPT,
  APT_PIN_REFRESH_ISSUE_TITLE,
  type AptPin,
  type AptScriptRunner,
  checkAptPins,
  classifyAptPinCheck,
  parseContainerAptPins,
} from "../lib/container_apt_pins.ts";
import { runContainerAptPins } from "../commands/container_apt_pins.ts";
import {
  imageNameTag,
  runningImageBase,
  runPushedAptPinChecks,
} from "../lib/pre_push_apt_pins.ts";
import { runPrePushGate } from "../lib/pre_push_gate.ts";
import { resolveEgressAllowlist } from "../lib/egress_allowlist.ts";
import { commitFile, gitOk } from "./support/git_repo_fixture.ts";

const BASE = "docker.io/library/ruby:3.4-trixie@sha256:" + "a".repeat(64);

const FIXTURE = `# comment
ARG BASE_IMAGE="${BASE}"
FROM \${BASE_IMAGE} AS toolchains
ARG SUDO_VERSION="1.9.16p2-3+deb13u9"
RUN set -eu; \\
    apt-get update; \\
    # a comment inside the instruction
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \\
        "sudo=\${SUDO_VERSION}"; \\
    rm -rf /var/lib/apt/lists/*
FROM toolchains
RUN apt-get install -y jq=1.7.1-6
`;

function pin(pkg: string, version: string, image = BASE): AptPin {
  return { package: pkg, version, image, line: 1 };
}

Deno.test("apt pins - the fixture's pins resolve through ARG defaults and stage aliases", () => {
  const parsed = parseContainerAptPins(FIXTURE);
  assert(parsed.ok, parsed.ok ? "" : parsed.error);
  assertEquals(
    parsed.pins.map((p) => [p.package, p.version, p.image, p.line]),
    [
      ["sudo", "1.9.16p2-3+deb13u9", BASE, 5],
      ["jq", "1.7.1-6", BASE, 12],
    ],
  );
});

Deno.test("apt pins - the repository Containerfile pins sudo exactly", async () => {
  const text = await Deno.readTextFile(
    new URL("../../../container/Containerfile", import.meta.url),
  );
  const parsed = parseContainerAptPins(text);
  assert(parsed.ok, parsed.ok ? "" : parsed.error);
  assertEquals(parsed.pins.map((p) => p.package), ["sudo"]);
  assertStringIncludes(parsed.pins[0]?.image ?? "", "@sha256:");
});

Deno.test("apt pins - an unpinned package fails unless allowUnpinned", () => {
  const text = `FROM debian:trixie\nRUN apt-get install -y curl sudo=1.0-1\n`;
  const strict = parseContainerAptPins(text);
  assert(!strict.ok);
  assertStringIncludes(strict.error, "curl is not pinned");
  const loose = parseContainerAptPins(text, { allowUnpinned: true });
  assert(loose.ok);
  assertEquals(loose.pins.map((p) => p.package), ["sudo"]);
});

Deno.test("apt pins - a pin naming an unknown build argument fails", () => {
  const parsed = parseContainerAptPins(
    `FROM debian:trixie\nRUN apt-get install -y "sudo=\${NOPE}"\n`,
  );
  assert(!parsed.ok);
  assertStringIncludes(parsed.error, "no default");
});

Deno.test("apt pins - a version apt would not accept fails", () => {
  const parsed = parseContainerAptPins(
    `FROM debian:trixie\nRUN apt-get install -y 'sudo=1.0$(id)'\n`,
  );
  assert(!parsed.ok);
});

Deno.test("apt pins - apt's not-found lines name the missing pins", () => {
  const pins = [pin("sudo", "1.0-1"), pin("jq", "1.7"), pin("curl", "8")];
  const outcome = classifyAptPinCheck(
    pins,
    100,
    "E: Version '1.0-1' for 'sudo' was not found\n" +
      "E: Unable to locate package jq\n",
  );
  assertEquals(outcome.kind, "missing");
  if (outcome.kind === "missing") {
    assertEquals(outcome.missing.map((p) => p.package), ["sudo", "jq"]);
  }
});

Deno.test("apt pins - lists not fetched are unreachable, other failures an error", () => {
  const pins = [pin("sudo", "1.0-1")];
  assertEquals(
    classifyAptPinCheck(pins, APT_LISTS_UNREACHABLE_EXIT, "E: Failed").kind,
    "unreachable",
  );
  assertEquals(
    classifyAptPinCheck(pins, 100, "E: Unmet dependencies").kind,
    "error",
  );
  assertEquals(classifyAptPinCheck(pins, 0, "").kind, "ok");
});

Deno.test("apt pins - pins reach apt as arguments, one dry run per image", async () => {
  const calls: { image: string; script: string; args: string[] }[] = [];
  const run: AptScriptRunner = (image, script, args) => {
    calls.push({ image, script, args });
    return Promise.resolve(
      image === "other:1"
        ? { code: 100, stderr: "E: Version '2' for 'jq' was not found" }
        : { code: 0, stderr: "" },
    );
  };
  const outcome = await checkAptPins(
    [pin("sudo", "1.0-1"), pin("jq", "2", "other:1"), pin("curl", "8")],
    run,
  );
  assertEquals(outcome.kind, "missing");
  assertEquals(calls.map((c) => [c.image, c.args]), [
    [BASE, ["sudo=1.0-1", "curl=8"]],
    ["other:1", ["jq=2"]],
  ]);
  assert(calls.every((c) => c.script === APT_PIN_CHECK_SCRIPT));
  assert(!APT_PIN_CHECK_SCRIPT.includes("sudo"));
  assertStringIncludes(APT_PIN_CHECK_SCRIPT, "--error-on=any update");
  assertStringIncludes(APT_PIN_CHECK_SCRIPT, "install -s");
});

/** A gh fake that answers the issue search with `listed` and records calls. */
function fakeGh(listed: unknown[]) {
  const calls: string[][] = [];
  return {
    calls,
    gh: (args: string[]) => {
      calls.push(args);
      if (args[1] === "list") return Promise.resolve(JSON.stringify(listed));
      return Promise.resolve("https://github.com/o/r/issues/9\n");
    },
  };
}

function commandDeps(
  gh: (args: string[]) => Promise<string>,
  stderr = "E: Version '1.9.16p2-3+deb13u9' for 'sudo' was not found",
) {
  return {
    readTextFile: () => Promise.resolve(FIXTURE),
    runnerFor: () => () => Promise.resolve({ code: 100, stderr }),
    gh,
    log: () => {},
  };
}

Deno.test("container-apt-pins - a vanished pin files one refresh issue", async () => {
  const { calls, gh } = fakeGh([]);
  const result = await runContainerAptPins(
    { notify: true, repo: "o/r", runtime: "docker", "run-url": "https://x/1" },
    commandDeps(gh),
  );
  assert(!result.success);
  assertStringIncludes(result.message, "filed refresh issue");
  const create = calls.find((c) => c[1] === "create");
  assert(create, "an issue is created");
  assertEquals(
    create[create.indexOf("--title") + 1],
    APT_PIN_REFRESH_ISSUE_TITLE,
  );
  const body = create[create.indexOf("--body") + 1] ?? "";
  assertStringIncludes(body, "sudo=1.9.16p2-3+deb13u9");
  assertStringIncludes(body, "https://x/1");
});

Deno.test("container-apt-pins - an open issue the Actions bot filed is left, not duplicated", async () => {
  const { calls, gh } = fakeGh([{
    number: 7,
    title: APT_PIN_REFRESH_ISSUE_TITLE,
    author: { login: "app/github-actions" },
  }]);
  const result = await runContainerAptPins(
    { notify: true, repo: "o/r" },
    commandDeps(gh),
  );
  assert(!result.success);
  assertStringIncludes(result.message, "#7 is already open");
  assert(!calls.some((c) => c[1] === "create"));
});

Deno.test("container-apt-pins - a same-titled issue someone else opened does not suppress the filing", async () => {
  const { calls, gh } = fakeGh([{
    number: 8,
    title: APT_PIN_REFRESH_ISSUE_TITLE,
    author: { login: "someone" },
  }]);
  await runContainerAptPins({ notify: true, repo: "o/r" }, commandDeps(gh));
  assert(calls.some((c) => c[1] === "create"));
});

Deno.test("container-apt-pins - without --notify nothing is filed, and unreachable lists fail", async () => {
  const { calls, gh } = fakeGh([]);
  const missing = await runContainerAptPins({}, commandDeps(gh));
  assert(!missing.success);
  assertEquals(calls.length, 0);
  const unreachable = await runContainerAptPins({}, {
    ...commandDeps(gh),
    runnerFor: () => () =>
      Promise.resolve({ code: APT_LISTS_UNREACHABLE_EXIT, stderr: "E: x" }),
  });
  assert(!unreachable.success);
  assertStringIncludes(unreachable.message, "nothing was checked");
});

Deno.test("container-apt-pins - --notify needs --repo, and --runtime is docker or podman", async () => {
  const { gh } = fakeGh([]);
  let dryRuns = 0;
  const passing = {
    ...commandDeps(gh),
    runnerFor: () => () => {
      dryRuns++;
      return Promise.resolve({ code: 0, stderr: "" });
    },
  };
  const noRepo = await runContainerAptPins({ notify: true }, passing);
  assert(!noRepo.success);
  assertStringIncludes(noRepo.message, "--notify needs --repo owner/repo");
  const badRuntime = await runContainerAptPins({ runtime: "sh -c" }, passing);
  assert(!badRuntime.success);
  assertStringIncludes(
    badRuntime.message,
    "--runtime must be docker or podman",
  );
  assertEquals(dryRuns, 0, "no dry run starts for refused arguments");
  assert((await runContainerAptPins({ runtime: "docker" }, passing)).success);
  assertEquals(dryRuns, 1);
});

Deno.test("apt pins - every mirror host the dry run fetches from is on the default egress allowlist", () => {
  const allowed = resolveEgressAllowlist({
    enabledProviderIds: [],
    imgbbConfigured: false,
  });
  for (const host of APT_MIRROR_HOSTS) {
    assert(allowed.includes(host), `${host} is not on the egress allowlist`);
  }
  // The worker's egress proxy only tunnels CONNECT on 443, so the dry run
  // rewrites the image's http sources to https.
  assertStringIncludes(APT_PIN_CHECK_SCRIPT, "s#http://#https://#g");
});

/** Whether apt-get runs here (Debian or Ubuntu hosts and CI). */
const aptAvailable = await new Deno.Command("apt-get", {
  args: ["--version"],
  stdout: "null",
  stderr: "null",
}).output().then((o) => o.success, () => false);

Deno.test({
  name:
    "apt pins - the real dry run reports an installed version the repository no longer carries as missing (skipped without apt-get)",
  ignore: !aptAvailable,
  fn: async () => {
    const root = await Deno.makeTempDir({ prefix: "apt-pins-real-6279-" });
    try {
      await Deno.mkdir(`${root}/repo`);
      await Deno.mkdir(`${root}/parts`);
      await Deno.mkdir(`${root}/confd`);
      await Deno.writeTextFile(
        `${root}/repo/Packages`,
        "Package: pinfix\nVersion: 2.0\nArchitecture: all\n" +
          "Maintainer: t <t@example.com>\nFilename: ./pinfix_2.0_all.deb\n" +
          "Size: 1\nDescription: fixture\n\n",
      );
      await Deno.writeTextFile(
        `${root}/repo/Release`,
        "Suite: fixture\nCodename: fixture\n" +
          "Date: Mon, 28 Dec 2026 00:00:00 UTC\n",
      );
      // The machine "has" 1.0 installed; the repository carries only 2.0.
      await Deno.writeTextFile(
        `${root}/status`,
        "Package: pinfix\nStatus: install ok installed\nArchitecture: all\n" +
          "Version: 1.0\nMaintainer: t\nDescription: fixture\n\n",
      );
      await Deno.writeTextFile(
        `${root}/sources.list`,
        `deb [trusted=yes] file:${root}/repo ./\n`,
      );
      await Deno.writeTextFile(
        `${root}/apt.conf`,
        `Dir::Etc::sourcelist "${root}/sources.list";\n` +
          `Dir::Etc::sourceparts "${root}/parts";\n` +
          `Dir::Etc::parts "${root}/confd";\n` +
          `Dir::State::status "${root}/status";\n`,
      );
      const run: AptScriptRunner = async (_image, script, args) => {
        const out = await new Deno.Command("sh", {
          args: ["-c", script, "apt-pin-check", ...args],
          env: { APT_CONFIG: `${root}/apt.conf` },
          stdout: "null",
          stderr: "piped",
        }).output();
        return { code: out.code, stderr: new TextDecoder().decode(out.stderr) };
      };
      const gone = await checkAptPins([pin("pinfix", "1.0")], run);
      assertEquals(gone.kind, "missing", JSON.stringify(gone));
      assertEquals(await checkAptPins([pin("pinfix", "2.0")], run), {
        kind: "ok",
      });
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("pre-push apt pins - the running image's base comes from its manifest copy", async () => {
  const base = await runningImageBase(() =>
    Promise.resolve(JSON.stringify({
      images: [{
        arg: "BASE_IMAGE",
        name: "docker.io/library/ruby",
        tag: "3.4-trixie",
      }],
    }))
  );
  assertEquals(base, "ruby:3.4-trixie");
  assertEquals(imageNameTag(BASE), "ruby:3.4-trixie");
  assertEquals(
    await runningImageBase(() => Promise.reject(new Error("x"))),
    null,
  );
});

/** A repository with `files` committed, cleaned up by the caller. */
async function repoWith(files: Record<string, string>) {
  const root = await Deno.makeTempDir({ prefix: "apt-pins-6279-" });
  await gitOk(["init", "-q", "-b", "main", root], root);
  await gitOk(["config", "user.email", "t@example.com"], root);
  await gitOk(["config", "user.name", "Test"], root);
  let head = "";
  for (const [path, text] of Object.entries(files)) {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (dir !== "") await Deno.mkdir(`${root}/${dir}`, { recursive: true });
    head = await commitFile(root, path, text, `add ${path}`);
  }
  return { root, head };
}

function stageDeps(code: number, stderr = "", warnings: string[] = []) {
  return {
    inImage: () => true,
    imageBase: () => Promise.resolve("ruby:3.4-trixie"),
    run: () => Promise.resolve({ code, stderr }),
    warn: (m: string) => warnings.push(m),
  };
}

Deno.test("pre-push apt pins - a pushed pin the mirror no longer carries blocks", async () => {
  const { root } = await repoWith({ "container/Containerfile": FIXTURE });
  try {
    const result = await runPushedAptPinChecks(
      root,
      ["container/Containerfile"],
      new Set(["container/Containerfile"]),
      stageDeps(100, "E: Version '1.7.1-6' for 'jq' was not found"),
    );
    assert(!result.ok);
    assertStringIncludes(result.error, "jq=1.7.1-6");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("pre-push apt pins - unreachable lists, another base, or a host run only warn", async () => {
  const other = FIXTURE.replace(BASE, "ubuntu:24.04");
  const { root } = await repoWith({
    "container/Containerfile": FIXTURE,
    "other/Dockerfile": other,
  });
  try {
    const tracked = new Set(["container/Containerfile", "other/Dockerfile"]);
    const warnings: string[] = [];
    const unreachable = await runPushedAptPinChecks(
      root,
      ["container/Containerfile"],
      tracked,
      stageDeps(APT_LISTS_UNREACHABLE_EXIT, "E: Failed", warnings),
    );
    assert(unreachable.ok);
    assertStringIncludes(warnings.join("\n"), "could not be fetched");

    const otherWarnings: string[] = [];
    let ran = false;
    const otherBase = await runPushedAptPinChecks(
      root,
      ["other/Dockerfile"],
      tracked,
      {
        ...stageDeps(0, "", otherWarnings),
        run: () => {
          ran = true;
          return Promise.resolve({ code: 0, stderr: "" });
        },
      },
    );
    assert(otherBase.ok);
    assert(
      !ran,
      "a pin of another base is not dry-run against this image's apt",
    );
    assertStringIncludes(otherWarnings.join("\n"), "not this image's base");

    const hostWarnings: string[] = [];
    const host = await runPushedAptPinChecks(
      root,
      ["container/Containerfile"],
      tracked,
      {
        ...stageDeps(0, "", hostWarnings),
        inImage: () => false,
      },
    );
    assert(host.ok);
    assertStringIncludes(hostWarnings.join("\n"), "not in the worker image");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("pre-push apt pins - a push without a container definition runs nothing", async () => {
  const result = await runPushedAptPinChecks(
    "/nonexistent",
    ["README.md"],
    new Set(["README.md"]),
    {
      ...stageDeps(0),
      run: () => Promise.reject(new Error("must not run")),
    },
  );
  assertEquals(result, { ok: true, checksRun: [] });
});

Deno.test("pre-push gate - a pushed Containerfile's pins are dry-run and named in checksRun", async () => {
  const { root, head } = await repoWith({ "container/Containerfile": FIXTURE });
  try {
    const seen: string[][] = [];
    const result = await runPrePushGate({
      cwd: root,
      stdin: `refs/heads/feature ${head} refs/heads/feature ${
        "0".repeat(40)
      }\n`,
      preFlightCommands: [],
      aptPins: {
        ...stageDeps(0),
        run: (_image, _script, args) => {
          seen.push(args);
          return Promise.resolve({ code: 0, stderr: "" });
        },
      },
    });
    assert(result.ok, result.ok ? "" : result.error.message);
    assertEquals(seen, [["sudo=1.9.16p2-3+deb13u9", "jq=1.7.1-6"]]);
    assert(
      result.value.checksRun.includes("apt pins (container/Containerfile)"),
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
