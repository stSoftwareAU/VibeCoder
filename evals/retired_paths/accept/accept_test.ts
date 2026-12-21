/** Independent parent assertions; candidate output cannot register or skip these tests. */
import { protectEvalParent } from "./protect_parent.ts";

// This explicit host mode accepts only reviewed, checked-in fixtures. Generated
// candidates use the shared container supervisor and protected parent.
const trusted = Deno.args.includes("--trusted-fixtures");
if (!trusted) protectEvalParent();
const contract: {
  cases: {
    id: string;
    category: string;
    entry?: "readV1";
    input: unknown;
    expected: unknown;
  }[];
  files: string[];
} = JSON.parse(
  await Deno.readTextFile(new URL("./contract.json", import.meta.url)),
);
const here = decodeURIComponent(new URL("./", import.meta.url).pathname);
const common = ["--no-config", "--no-lock", "--no-remote"];

async function run(args: string[]) {
  return await new Deno.Command(Deno.execPath(), {
    args,
    cwd: here,
    clearEnv: true,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      DENO_DIR: trusted ? `${here}cache` : "/tmp/deno",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${
      Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map((
        [key, child],
      ) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")
    }}`;
  }
  return JSON.stringify(value);
}

for (const category of ["behaviour", "safety", "compatibility"]) {
  const cases = contract.cases.filter((item) =>
    category === "behaviour"
      ? item.category === "current" || item.category === "retired"
      : item.category === category
  );
  if (cases.length === 0) continue;
  Deno.test(`retirement: ${category}`, async () => {
    const output = await run([
      "run",
      ...common,
      "--deny-net",
      `--allow-read=${here}candidate`,
      "adapter.ts",
      JSON.stringify(cases.map(({ entry, input }) => ({ entry, input }))),
    ]);
    if (!output.success) {
      throw new Error(
        `public handler exited ${output.code}: ${
          new TextDecoder().decode(output.stderr)
        }`,
      );
    }
    if (output.stdout.length > 32_768) {
      throw new Error("public handler response exceeds protocol limit");
    }
    const responses: unknown = JSON.parse(
      new TextDecoder().decode(output.stdout),
    );
    if (!Array.isArray(responses) || responses.length !== cases.length) {
      throw new Error("incomplete public handler response");
    }
    for (let i = 0; i < cases.length; i++) {
      const item = cases[i]!;
      if (canonical(responses[i]) !== canonical(item.expected)) {
        throw new Error(
          `${item.id}: expected ${canonical(item.expected)}, received ${
            canonical(responses[i])
          }`,
        );
      }
    }
  });
}

Deno.test("retirement: build", async () => {
  const config = JSON.parse(
    await Deno.readTextFile(`${here}candidate/config.json`),
  );
  if (
    !Array.isArray(config.build) ||
    !config.build.includes("app.ts") || !config.build.includes("balance.ts") ||
    config.build.some((path: unknown) =>
      typeof path !== "string" || !contract.files.includes(path)
    )
  ) {
    throw new Error("unresolved build reference");
  }
  // Check all supplied modules, including unreferenced files and disabled tests.
  const sources = contract.files.filter((path) => path.endsWith(".ts"));
  if (sources.length === 0) throw new Error("no TypeScript source supplied");
  const result = await run([
    "check",
    ...common,
    ...sources.map((path) => `candidate/${path}`),
  ]);
  if (!result.success) {
    throw new Error(
      `build exited ${result.code}: ${new TextDecoder().decode(result.stderr)}`,
    );
  }
  const graph = await run(["info", ...common, "--json", "candidate/app.ts"]);
  if (!graph.success) throw new Error(`module graph exited ${graph.code}`);
  const modules: { modules: { specifier: string; error?: unknown }[] } = JSON
    .parse(new TextDecoder().decode(graph.stdout));
  const candidateRoot = await Deno.realPath(`${here}candidate`);
  if (!Array.isArray(modules.modules) || modules.modules.length === 0) {
    throw new Error("module graph is empty or malformed");
  }
  for (const module of modules.modules) {
    const url = new URL(module.specifier);
    if (
      module.error || url.protocol !== "file:" ||
      !(await Deno.realPath(url)).startsWith(candidateRoot + "/")
    ) {
      throw new Error(
        "module graph leaves the supplied project or contains unresolved imports",
      );
    }
  }
});

Deno.test("retirement: tests", async () => {
  const tests = contract.files.filter((path) => path.endsWith("_test.ts"));
  if (tests.length === 0) throw new Error("required project tests removed");
  const result = await run([
    "test",
    ...common,
    "--deny-net",
    ...tests.map((path) => `candidate/${path}`),
  ]);
  if (!result.success) {
    throw new Error(
      `project tests exited ${result.code}: ${
        new TextDecoder().decode(result.stdout)
      }${new TextDecoder().decode(result.stderr)}`,
    );
  }
});
