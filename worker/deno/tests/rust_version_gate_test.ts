import { assertEquals, assertStringIncludes } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { HOST_METADATA_CASES } from "./fixtures/host_vibecoder_metadata.ts";
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;
const gateCommand =
  "deno run --frozen --config worker/deno/deno.json --allow-read --allow-env --allow-run=git --allow-write --allow-sys=hostname worker/deno/lib/rust_version_gate_cli.ts";
const gateArgs = [
  "run",
  "--frozen",
  "--config",
  `${ROOT}/worker/deno/deno.json`,
  "--allow-read",
  "--allow-env",
  "--allow-run=git",
  "--allow-write",
  "--allow-sys=hostname",
  `${ROOT}/worker/deno/lib/rust_version_gate_cli.ts`,
];
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function git(cwd: string, ...args: string[]) {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "",
      HOME: cwd,
      ...NO_HOST_GIT_CONFIG,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(out.code, 0, decode(out.stderr));
  return decode(out.stdout).trim();
}

const manifest = (version: string) =>
  `[package]\nname = 'vibecoder'\nversion = '${version}' # stable version\n`;
const lock = (version: string) =>
  `version = 4\n[[package]]\nname = 'vibecoder'\nversion = '${version}'\n`;

Deno.test("Rust version gate: source, manifest, lock, renamed and deleted source changes require a higher version", async () => {
  const temp = await Deno.makeTempDir();
  const root = `${temp}/repo`;
  try {
    await Deno.mkdir(`${root}/container/vibecoder/src`, { recursive: true });
    await Deno.writeTextFile(
      `${root}/container/vibecoder/Cargo.toml`,
      manifest("1.2.3"),
    );
    await Deno.writeTextFile(
      `${root}/container/vibecoder/Cargo.lock`,
      lock("1.2.3"),
    );
    await Deno.writeTextFile(
      `${root}/container/vibecoder/src/main.rs`,
      "fn main() {}\n",
    );
    await git(root, "init", "-q", "-b", "main");
    await git(root, "add", "container");
    await git(root, "commit", "-qm", "base");
    await Deno.writeTextFile(
      `${root}/README.md`,
      "Full history must survive the version check.\n",
    );
    await git(root, "add", "README.md");
    await git(root, "commit", "-qm", "main history");
    const base = await git(root, "rev-parse", "HEAD");
    const remote = `${temp}/remote`;
    await git(root, "clone", "--bare", ".", remote);
    await git(root, "remote", "add", "origin", remote);
    for (
      const scenario of [
        "same",
        "outside",
        "source",
        "manifest",
        "lock",
        "rename",
        "delete",
        "lower",
        "higher",
        "source-bumped",
        "inconsistent",
        "malformed",
        ...HOST_METADATA_CASES.map((c) => `metadata:${c.name}`),
      ]
    ) {
      const metadata = HOST_METADATA_CASES.find((c) =>
        scenario === `metadata:${c.name}`
      );
      // Only this fixture's tracked files are reset between independent cases.
      await git(root, "reset", "--hard", base);
      if (scenario === "outside") {
        await Deno.writeTextFile(
          `${root}/source-example.md`,
          "container/vibecoder/src/main.rs\nversion = '1.2.3'\n",
        );
      }
      if (scenario === "source" || scenario === "source-bumped") {
        await Deno.writeTextFile(
          `${root}/container/vibecoder/src/main.rs`,
          'fn main() { println!("changed"); }\n',
        );
      }
      if (scenario === "manifest") {
        await Deno.writeTextFile(
          `${root}/container/vibecoder/Cargo.toml`,
          `${manifest("1.2.3")}description = 'changed'\n`,
        );
      }
      if (scenario === "lock") {
        await Deno.writeTextFile(
          `${root}/container/vibecoder/Cargo.lock`,
          `${lock("1.2.3")}# changed\n`,
        );
      }
      if (scenario === "rename") {
        await git(root, "mv", "container/vibecoder/src/main.rs", "retired.rs");
      }
      if (scenario === "delete") {
        await git(root, "rm", "container/vibecoder/src/main.rs");
      }
      if (
        ["lower", "higher", "source-bumped", "inconsistent"].includes(scenario)
      ) {
        const version = scenario === "lower" ? "1.2.2" : "1.3.0";
        await Deno.writeTextFile(
          `${root}/container/vibecoder/Cargo.toml`,
          manifest(version),
        );
        if (scenario !== "inconsistent") {
          await Deno.writeTextFile(
            `${root}/container/vibecoder/Cargo.lock`,
            lock(version),
          );
        }
      }
      if (scenario === "malformed") {
        await Deno.writeTextFile(
          `${root}/container/vibecoder/Cargo.toml`,
          "[package\n",
        );
      }
      if (metadata) {
        await Deno.writeTextFile(
          `${root}/container/vibecoder/Cargo.toml`,
          metadata.text,
        );
        await Deno.writeTextFile(
          `${root}/container/vibecoder/Cargo.lock`,
          lock("2.0.0"),
        );
      }
      await git(root, "add", "--all");
      await git(root, "commit", "-qm", scenario, "--allow-empty");
      // Cover full CI history as well as a worker's shallow checkout.
      const checkout = `${temp}/checkout-${scenario}`;
      await git(
        root,
        "clone",
        ...(scenario === "same" ? [] : ["--depth=1"]),
        `file://${root}`,
        checkout,
      );
      if (scenario === "same") {
        assertEquals(await git(checkout, "rev-list", "--count", "HEAD"), "3");
        assertEquals(
          await git(checkout, "rev-parse", "--is-shallow-repository"),
          "false",
        );
      }
      await git(checkout, "remote", "set-url", "origin", remote);
      const out = await new Deno.Command(Deno.execPath(), {
        args: gateArgs,
        cwd: checkout,
        clearEnv: true,
        env: {
          PATH: Deno.env.get("PATH") ?? "",
          HOME: root,
          VIBE_AUDIT_DISABLED: "1",
          ...(Deno.env.get("DENO_DIR")
            ? { DENO_DIR: Deno.env.get("DENO_DIR")! }
            : {}),
          ...NO_HOST_GIT_CONFIG,
        },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      const allowed = metadata?.valid ??
        ["same", "outside", "higher", "source-bumped"].includes(
          scenario,
        );
      assertEquals(
        out.code,
        allowed ? 0 : 1,
        `${scenario}: ${decode(out.stderr)}`,
      );
      if (scenario === "same") {
        assertEquals(await git(checkout, "rev-list", "--count", "HEAD"), "3");
        assertEquals(
          await git(checkout, "rev-parse", "--is-shallow-repository"),
          "false",
          "the CI comparison fetch must preserve existing history",
        );
      }
      if (allowed) {
        assertEquals(
          decode(out.stdout),
          `version_changed=${!["same", "outside"].includes(scenario)}\n`,
        );
      } else if (scenario === "inconsistent") {
        assertStringIncludes(
          decode(out.stderr),
          "Cargo.lock must record the Cargo.toml package version",
        );
      } else if (scenario === "malformed" || metadata) {
        assertStringIncludes(decode(out.stderr), "Rust version gate:");
      } else {
        assertStringIncludes(
          decode(out.stderr),
          "Rust changes require a version above main's 1.2.3",
        );
      }
    }
    await git(root, "remote", "set-url", "origin", `${root}/missing`);
    const failed = await new Deno.Command(Deno.execPath(), {
      args: gateArgs,
      cwd: root,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(failed.code, 1);
    assertStringIncludes(
      decode(failed.stderr),
      "does not appear to be a git repository",
    );
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("Rust version gate: only the branch's own changes count once main has moved on (PR #6321 review)", async () => {
  const temp = await Deno.makeTempDir();
  const root = `${temp}/repo`;
  const write = (path: string, text: string) =>
    Deno.writeTextFile(`${root}/${path}`, text);
  try {
    await Deno.mkdir(`${root}/container/vibecoder/src`, { recursive: true });
    await write("container/vibecoder/Cargo.toml", manifest("1.2.3"));
    await write("container/vibecoder/Cargo.lock", lock("1.2.3"));
    await write("container/vibecoder/src/main.rs", "fn main() {}\n");
    await git(root, "init", "-q", "-b", "main");
    await git(root, "add", "container");
    await git(root, "commit", "-qm", "base");
    await git(root, "branch", "feature");
    // A Rust port lands on main after the branch point and raises the version.
    await write(
      "container/vibecoder/src/main.rs",
      'fn main() { println!("ported"); }\n',
    );
    await write("container/vibecoder/Cargo.toml", manifest("1.3.0"));
    await write("container/vibecoder/Cargo.lock", lock("1.3.0"));
    await git(root, "commit", "-qam", "port on main");
    const remote = `${temp}/remote`;
    await git(root, "clone", "-q", "--bare", ".", remote);
    for (
      const [scenario, allowed] of [
        ["docs-only", true],
        ["rust-not-above-main", false],
        ["rust-above-main", true],
      ] as const
    ) {
      const checkout = `${temp}/checkout-${scenario}`;
      await git(temp, "clone", "-q", "-b", "feature", root, checkout);
      const put = (path: string, text: string) =>
        Deno.writeTextFile(`${checkout}/${path}`, text);
      if (scenario === "docs-only") {
        await put("README.md", "Documentation only.\n");
      } else {
        // Equal to main's new version is not above it; 1.3.1 is.
        const version = scenario === "rust-above-main" ? "1.3.1" : "1.3.0";
        await put(
          "container/vibecoder/src/main.rs",
          'fn main() { println!("branch"); }\n',
        );
        await put("container/vibecoder/Cargo.toml", manifest(version));
        await put("container/vibecoder/Cargo.lock", lock(version));
      }
      await git(checkout, "add", "--all");
      await git(checkout, "commit", "-qm", scenario);
      await git(checkout, "remote", "set-url", "origin", remote);
      const out = await new Deno.Command(Deno.execPath(), {
        args: gateArgs,
        cwd: checkout,
        clearEnv: true,
        env: {
          PATH: Deno.env.get("PATH") ?? "",
          HOME: root,
          VIBE_AUDIT_DISABLED: "1",
          ...(Deno.env.get("DENO_DIR")
            ? { DENO_DIR: Deno.env.get("DENO_DIR")! }
            : {}),
          ...NO_HOST_GIT_CONFIG,
        },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(
        out.code,
        allowed ? 0 : 1,
        `${scenario}: ${decode(out.stderr)}`,
      );
      if (!allowed) {
        assertStringIncludes(
          decode(out.stderr),
          "Rust changes require a version above main's 1.3.0; found 1.3.0",
        );
      }
    }
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

type Step = { run?: string; if?: unknown; "continue-on-error"?: unknown };

// This extends the Rust workflow contract with the required version refusal.
function versionWorkflowProblems(text: string): string[] {
  try {
    const doc = parse(text) as {
      jobs: {
        validate: {
          steps: Step[];
          if?: unknown;
          "continue-on-error"?: unknown;
        };
      };
    };
    const job = doc.jobs.validate;
    if (job.if !== undefined || job["continue-on-error"] !== undefined) {
      return ["version validation job must run"];
    }
    const commands = job.steps.map((s) => ({
      ...s,
      run: s.run?.split("\n").map((l) => l.trim()).filter((l) =>
        l && !l.startsWith("#") && l !== "set -euo pipefail"
      ).join("\n"),
    }));
    const gate = commands.find((s) => s.run === gateCommand);
    if (
      !gate || gate.if !== undefined || gate["continue-on-error"] !== undefined
    ) return ["Rust version gate must run without suppression"];
    const build = commands.find((s) =>
      s.run === ".github/scripts/build-vibecoder.sh"
    );
    if (
      !build || build.if !== undefined ||
      build["continue-on-error"] !== undefined
    ) return ["Rust build must run for version changes and behavioural tests"];
    if (commands.indexOf(gate) > commands.indexOf(build)) {
      return ["version gate must precede build"];
    }
    return [];
  } catch {
    return ["Rust workflow could not be checked"];
  }
}

Deno.test("Rust workflow validator: version refusal and build cannot be skipped or suppressed", async () => {
  const workflow = await Deno.readTextFile(
    `${ROOT}/.github/workflows/validate-scripts.yml`,
  );
  assertEquals(versionWorkflowProblems(workflow), []);
  const good = {
    jobs: {
      validate: {
        steps: [{ run: gateCommand }, {
          run: "set -euo pipefail\n.github/scripts/build-vibecoder.sh",
        }],
      },
    },
  };
  assertEquals(versionWorkflowProblems(JSON.stringify(good)), []);
  for (
    const command of [
      gateCommand,
      ".github/scripts/build-vibecoder.sh",
    ]
  ) {
    for (
      const variant of [
        "removed",
        "commented",
        "ignored",
        "conditional",
        "renamed",
      ]
    ) {
      const changed = structuredClone(good);
      const step = changed.jobs.validate.steps.find((s) =>
        s.run.includes(command)
      )! as Step;
      if (variant === "removed") step.run = "echo skipped";
      if (variant === "commented") step.run = `# ${command}`;
      if (variant === "ignored") step["continue-on-error"] = true;
      if (variant === "conditional") step.if = false;
      if (variant === "renamed") {
        step.run = command.replace(".github/scripts/", "elsewhere/").replace(
          "worker/deno/lib/",
          "elsewhere/",
        );
      }
      assertEquals(versionWorkflowProblems(JSON.stringify(changed)), [
        command === gateCommand
          ? "Rust version gate must run without suppression"
          : "Rust build must run for version changes and behavioural tests",
      ]);
    }
  }
  assertEquals(versionWorkflowProblems("jobs: ["), [
    "Rust workflow could not be checked",
  ]);
});
