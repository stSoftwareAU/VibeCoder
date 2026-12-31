/**
 * Holds `vibecoder callback-conformance`, the Rust copy of the post-run
 * callback contract, to the worker's own TypeScript runner (Issue #6241).
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { callbackConformanceCommand } from "../commands/callback_conformance.ts";
import {
  type ConformanceHooks,
  runCallbackConformance,
  writeHook,
} from "../lib/callback_conformance.ts";
import { buildDefaultWorkerConfig } from "../lib/config_defaults.ts";
import { inheritedEnv } from "../lib/run_callbacks.ts";
import { redactSecrets } from "../lib/secret_redaction.ts";
import { parseArgs } from "../mod.ts";
import {
  rustConformance,
  rustConformanceArgv,
} from "./fixtures/vibecoder_conformance.ts";

const notPosix = Deno.build.os === "windows";

/** Variables the hook's shell or its caller sets, not the runner. */
const SHELL_ENV = new Set(["_", "SHLVL", "PWD", "OLDPWD"]);

/** Scratch directory for one test. */
async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-conformance-rust-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** The first executable of this name on PATH. */
async function onPath(name: string): Promise<string> {
  for (const dir of (Deno.env.get("PATH") ?? "").split(":")) {
    try {
      const info = await Deno.stat(`${dir}/${name}`);
      if (info.isFile && ((info.mode ?? 0) & 0o111) !== 0) {
        return `${dir}/${name}`;
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  throw new Error(`${name} is not on PATH`);
}

Deno.test({
  name: "callback_conformance Rust - runs with no Deno on PATH",
  ignore: notPosix,
  fn: async () => {
    await withDir(async (bin) => {
      const tools = ["cp", "env", "ps", "sleep", "sort"];
      for (const tool of tools) {
        await Deno.symlink(await onPath(tool), `${bin}/${tool}`);
      }
      const entries = await Array.fromAsync(Deno.readDir(bin));
      assertEquals(entries.map((e) => e.name).sort(), tools, "no deno in it");

      const result = await rustConformance({}, { PATH: bin });

      assert(result.success, result.message);
      assertStringIncludes(result.message, "7/7 checks passed");
    });
  },
});

/** Remove what differs between any two runs, whichever implementation ran. */
function normalise(message: string): string {
  return message
    .replace(
      /vibe-callback-conformance-[^/\s)]+/g,
      "vibe-callback-conformance-X",
    )
    .replace(
      /(saw only its own facts \()([^)]*)\)/,
      (_, lead: string, list: string) =>
        `${lead}${list.split(", ").sort().join(", ")})`,
    )
    .trimEnd();
}

/** Arguments, then any literals the Rust message must also carry. */
type Case = [string[], ...string[]];

/** Run both commands with each case's arguments and compare what they print. */
async function compareWithTypeScript(
  t: Deno.TestContext,
  cases: Case[],
): Promise<void> {
  for (const [argv, ...literals] of cases) {
    await t.step(JSON.stringify(argv), async () => {
      const [typescript, rust] = await Promise.all([
        callbackConformanceCommand.execute(
          parseArgs(["callback-conformance", ...argv]).args,
          buildDefaultWorkerConfig(),
        ),
        rustConformanceArgv(argv),
      ]);

      // `mod.ts` masks the console, so a real run prints this redacted.
      const printed = redactSecrets(typescript.message);
      assertEquals(normalise(rust.message), normalise(printed));
      assertEquals(rust.success, typescript.success);
      // So the comparison is not only relative.
      for (const literal of literals) {
        assertStringIncludes(rust.message, literal);
      }
      // No argument or hook output may carry the token through.
      assert(!rust.message.includes(github), rust.message);
      assert(!JSON.stringify(rust.data ?? {}).includes(github));
    });
  }
}

Deno.test({
  name: "callback_conformance Rust - prints what the TypeScript command prints",
  ignore: notPosix,
  fn: async (t) => {
    await withDir(async (dir) => {
      const boom = await writeHook(dir, "boom.sh", "echo boom >&2\nexit 3");
      // 5,000 UTF-16 code units, so the two 4,000-unit limits are compared.
      const long = await writeHook(
        dir,
        "long.sh",
        `printf '%s' '${"\u{1F600}".repeat(2500)}' >&2\nexit 1`,
      );
      const killed = await writeHook(dir, "killed.sh", "kill -9 $$");
      const ordinaryPath = "/opt/MyApp/bin/report-tool2: line 3: no such file";
      const unbound = "VIBECODER_CALLBACK_CONTEXT: unbound variable";
      const missingTool = await writeHook(
        dir,
        "missing-tool.sh",
        `echo "${ordinaryPath}" >&2\necho "${unbound}" >&2\nexit 1`,
      );
      const plain = `${dir}/not-executable.sh`;
      await Deno.writeTextFile(plain, "#!/bin/sh\nexit 0\n", { mode: 0o600 });

      await compareWithTypeScript(t, [
        [[]],
        [
          ["--success", boom, "--failure", long],
          "success=failed(exit 3) boom",
          "… [truncated]",
        ],
        [
          ["--success", `/nope/${github}`, "--always", `${dir}/missing.sh`],
          "'/nope/***REDACTED***'",
        ],
        [["--success", plain]],
        [
          ["--success", killed, "--always", missingTool],
          ordinaryPath,
          unbound,
        ],
        [["stray", "--unknown", "x"]],
      ]);
    });
  },
});

Deno.test({
  name:
    "callback_conformance Rust - refuses arguments in the words of the TypeScript command",
  ignore: notPosix,
  fn: async (t) => {
    await compareWithTypeScript(t, [
      [
        ["--success", "rel"],
        "--success must be an absolute path on the worker's filesystem " +
        '(got "rel"); a relative path is rejected because the worker\'s ' +
        "working directory changes between runs",
      ],
      [["--success", github], '(got "***REDACTED***")'],
      [["--success", "42"]],
      [["--success"]],
      [["--success", "null"]],
      [["--success", "[1]"]],
      [["--success", "{}"]],
      [["--success", "[abc"]],
      [["--failure", "   "]],
      [["--always", '"/opt/a\\u0000.sh"']],
      [["--timeout-seconds", "0"]],
      [["--timeout-seconds", "1.5"]],
      [["--timeout-seconds", "3601"]],
      [["--timeout-seconds", "soon"]],
      [["--timeout-seconds", "null"]],
      [["--timeout-seconds"]],
      [["--timeout-seconds", "0", "--success", "rel"]],
      [["--host_failure", "/x"]],
      [["--host-failure", "/x"]],
    ]);
  },
});

const EVENTS = ["success", "failure", "always", "cycle"] as const;

/** Hooks that keep each invocation's environment and context document. */
async function recordingHooks(dir: string): Promise<ConformanceHooks> {
  const hooks: ConformanceHooks = {};
  for (const event of EVENTS) {
    hooks[event] = await writeHook(
      dir,
      `${event}.sh`,
      [
        "n=1",
        `while [ -e "${dir}/env-${event}-$n" ]; do n=$((n+1)); done`,
        `env | sort > "${dir}/env-${event}-$n"`,
        `cp "$VIBECODER_CALLBACK_CONTEXT" "${dir}/ctx-${event}-$n"`,
      ].join("\n"),
    );
  }
  return hooks;
}

/** The recorded files, by name; environments without the unstable values. */
async function recordings(dir: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for await (const entry of Deno.readDir(dir)) {
    if (!/^(env|ctx)-/.test(entry.name)) continue;
    let text = await Deno.readTextFile(`${dir}/${entry.name}`);
    if (entry.name.startsWith("env-")) {
      text = text.split("\n").filter((line) => {
        const name = line.split("=", 1)[0]!;
        return name !== "VIBECODER_CALLBACK_CONTEXT" && !SHELL_ENV.has(name);
      }).join("\n");
    }
    found[entry.name] = text;
  }
  return found;
}

Deno.test({
  name:
    "callback_conformance Rust - hands every hook the environment and context document the worker's runner does",
  ignore: notPosix,
  fn: async () => {
    await withDir(async (dir) => {
      const tsDir = `${dir}/typescript`;
      const rustDir = `${dir}/rust`;
      await Deno.mkdir(tsDir);
      await Deno.mkdir(rustDir);

      const tsHooks = await recordingHooks(tsDir);
      const rustHooks = await recordingHooks(rustDir);
      const [report, rust] = await Promise.all([
        runCallbackConformance({ hooks: tsHooks }),
        rustConformance({ ...rustHooks }, Deno.env.toObject()),
      ]);
      assert(report.passed);
      assert(rust.success, rust.message);

      const expected = await recordings(tsDir);
      const actual = await recordings(rustDir);
      for (const event of EVENTS) {
        for (const kind of ["env", "ctx"]) {
          assert(expected[`${kind}-${event}-1`], `no ${kind} for ${event}`);
          assert(actual[`${kind}-${event}-1`], `no ${kind} for ${event}`);
        }
      }
      // Context documents byte for byte, environments line for line.
      assertEquals(actual, expected);
      assertStringIncludes(actual["ctx-success-1"]!, '"schemaVersion": 2');
    });
  },
});

Deno.test({
  name:
    "callback_conformance Rust - passes on only the inherited variables the worker's runner does",
  ignore: notPosix,
  fn: async () => {
    await withDir(async (dir) => {
      const custom: Record<string, string> = {
        PATH: Deno.env.get("PATH")!,
        HTTPS_PROXY: "http://user:pw@proxy:1",
        HTTP_PROXY: "http://proxy:1",
        NO_PROXY: "localhost",
        LANG: "C",
        TZ: "UTC",
        SECRET_THING: "not-for-hooks",
      };
      const cycle = await writeHook(dir, "cycle.sh", `env > "${dir}/env.txt"`);

      const result = await rustConformance({ cycle }, custom);
      assert(result.success, result.message);

      const seen = Object.fromEntries(
        (await Deno.readTextFile(`${dir}/env.txt`)).split("\n")
          .filter((line) => line.includes("="))
          .map((line) => {
            const at = line.indexOf("=");
            return [line.slice(0, at), line.slice(at + 1)];
          })
          .filter(([name]) =>
            !name!.startsWith("VIBECODER_") && !SHELL_ENV.has(name!)
          ),
      );
      assertEquals(seen, inheritedEnv((name) => custom[name]));
      assertEquals(seen.HTTP_PROXY, "http://proxy:1");
      assertEquals("HTTPS_PROXY" in seen, false);
      assertEquals("SECRET_THING" in seen, false);
    });
  },
});

/** A credential-bearing line, and the part of it that must not survive. */
interface Shape {
  name: string;
  text: string;
  secret: string;
}

// Built from pieces at run time, so no scanner sees a credential in the source.
const body = (length: number) =>
  "Ab3dE5gH7jK9mN1pQ3sT5vW7yZ9".repeat(8).slice(0, length);
const shape = (name: string, secret: string, prefix = ""): Shape => ({
  name,
  text: `${prefix}${secret}`,
  secret,
});
const github = ["ghp", body(36)].join("_");
const hex = "0f1e2d3c".repeat(4);
const keyBody = body(64);
// Every `-` or `_` piece is under 20 characters; 33 in all.
const splitBody = [body(11), body(12), body(8)].join("-");
const marker = (edge: string) => `-----${edge} ${"PRIVATE"} KEY-----`;

const SHAPES: Shape[] = [
  shape("GitHub classic token", github),
  shape("GitHub fine-grained token", ["github", "pat", body(82)].join("_")),
  shape("Anthropic key", ["sk", "ant", "api03", body(95)].join("-")),
  shape("OpenAI key", ["sk", "proj", body(48)].join("-")),
  shape("Google API key", "AIzaSy" + body(33)),
  shape("Google access token", ["ya29", body(60)].join(".")),
  shape("Google refresh token", ["1/", "0" + body(60)].join("/")),
  shape("AWS access key id", "AKIA" + "QZ7XW3ER".repeat(2)),
  shape("AWS secret key", body(40), "aws_secret_access_key = "),
  shape("Bearer header", body(32), "Authorization: Bearer "),
  shape("Basic header", btoa(`user:${body(20)}`), "Authorization: Basic "),
  {
    name: "URL userinfo",
    text: `https://user:${body(14)}@host.example/x`,
    secret: body(14),
  },
  shape("short NAME_TOKEN value", "q7w8e9", "NAME_TOKEN="),
  {
    name: "quoted password",
    text: `PASSWORD: "${["two", "words"].join(" ")}"`,
    secret: ["two", "words"].join(" "),
  },
  shape("--api-key value", body(18), "--api-key "),
  {
    name: "PEM private key",
    text: [marker("BEGIN"), keyBody, marker("END")].join("\n"),
    secret: keyBody,
  },
  shape("32-hex", hex),
  shape("base64-encoded GitHub token", btoa(github)),
  shape("Google API key in a path", "AIzaSy" + splitBody, "/nope/"),
  shape("`sk-` key in a path", ["sk", "proj", splitBody].join("-"), "/nope/"),
];

Deno.test({
  name:
    "callback_conformance Rust - masks the credential shapes the worker's redactor masks",
  ignore: notPosix,
  fn: async () => {
    const diagnostic = "cp: cannot stat '/opt/vibe-hooks/report.txt'";
    // One hook per event, three shapes to a run; `always` runs twice.
    const slots = [
      ["success", 1],
      ["failure", 1],
      ["always", 2],
    ] as const;
    const batches: Shape[][] = [];
    for (let i = 0; i < SHAPES.length; i += slots.length) {
      batches.push(SHAPES.slice(i, i + slots.length));
    }

    await withDir(async (dir) => {
      await Promise.all(batches.map(async (batch, b) => {
        const hooks: Record<string, string> = {};
        let expected = 0;
        for (const [i, one] of batch.entries()) {
          const [event, runs] = slots[i]!;
          const text = `${diagnostic}\n${one.text}\n`;
          const redacted = redactSecrets(text);
          assert(
            !redacted.includes(one.secret),
            `the worker does not mask ${one.name}`,
          );
          assertStringIncludes(redacted, diagnostic);

          const file = `${dir}/${b}-${event}.txt`;
          await Deno.writeTextFile(file, text);
          hooks[event] = await writeHook(
            dir,
            `${b}-${event}.sh`,
            `cat "${file}" >&2\nexit 1`,
          );
          expected += runs;
        }

        const result = await rustConformance(hooks);

        assertEquals(result.success, false, result.message);
        for (const one of batch) {
          assert(
            !result.message.includes(one.secret),
            `${one.name} survived:\n${result.message}`,
          );
        }
        const survived = result.message.split(diagnostic).length - 1;
        assert(
          survived >= expected,
          `${batch.map((one) => one.name).join(", ")}: the diagnostic ` +
            `appears ${survived} times, not ${expected}:\n${result.message}`,
        );
      }));
    });
  },
});
