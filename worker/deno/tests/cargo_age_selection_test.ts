/** Native Cargo graph selection under release-age constraints (Issue #5751). */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { selectCargoGraph } from "../lib/cargo_age_selection.ts";
import { parseCargoLockInventory } from "../lib/cargo_lock_inventory.ts";
import type { RegistryVersionInfo } from "../lib/osv_advisory_scan.ts";

const NOW = new Date("2026-12-07T00:00:00Z");
const OLD = "2026-12-01T00:00:00Z";
const YOUNG = "2026-12-06T23:00:00Z";

async function withCargoGraph(run: (fixture: {
  dir: string;
  cargo: (...args: string[]) => Promise<{ code: number; output: string }>;
  read: () => Promise<string>;
  baseline: string;
}) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "cargo-age-" });
  const cargo = async (...args: string[]) => {
    const result = await new Deno.Command("cargo", {
      args, cwd: dir, stdin: "null", stdout: "piped", stderr: "piped",
      clearEnv: true, env: {
        PATH: Deno.env.get("PATH") ?? "", HOME: dir, CARGO_HOME: `${dir}/cargo-home`,
        RUSTUP_HOME: Deno.env.get("RUSTUP_HOME") ?? `${Deno.env.get("HOME")}/.rustup`,
      },
    }).output();
    return { code: result.code, output: new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr) };
  };
  try {
    await Deno.mkdir(`${dir}/.cargo`, { recursive: true });
    await Deno.mkdir(`${dir}/src`);
    await Deno.writeTextFile(`${dir}/.cargo/config.toml`, '[source.crates-io]\nreplace-with = "vendored-sources"\n[source.vendored-sources]\ndirectory = "vendor"\n');
    await Deno.writeTextFile(`${dir}/src/lib.rs`, "");
    await Deno.writeTextFile(`${dir}/Cargo.toml`, '[package]\nname="consumer"\nversion="1.0.0"\nedition="2021"\n[dependencies]\nparent="1"\nindependent="1"\n');
    for (const [name, version, dependency] of [
      ["child", "1.0.0", ""], ["child", "1.1.0", ""],
      ["parent", "1.0.0", 'child="1"'], ["parent", "1.1.0", 'child="^1.1"'],
      ["independent", "1.0.0", ""], ["independent", "1.1.0", ""],
    ]) {
      const path = `${dir}/vendor/${name}-${version}`;
      await Deno.mkdir(`${path}/src`, { recursive: true });
      await Deno.writeTextFile(`${path}/src/lib.rs`, "");
      await Deno.writeTextFile(`${path}/Cargo.toml`, `[package]\nname="${name}"\nversion="${version}"\nedition="2021"\n[dependencies]\n${dependency}\n`);
      await Deno.writeTextFile(`${path}/.cargo-checksum.json`, '{"files":{},"package":null}');
    }
    const initial = await cargo("generate-lockfile", "--offline");
    assertEquals(initial.code, 0, initial.output);
    for (const name of ["parent", "child", "independent"]) {
      const result = await cargo("update", "--offline", "-p", name, "--precise", "1.0.0");
      console.error("PRECISE", name, result);
      assertEquals(result.code, 0, result.output);
    }
    const read = () => Deno.readTextFile(`${dir}/Cargo.lock`);
    const baseline = await read();
    console.error("BASELINE", baseline);
    const updated = await cargo("update", "--offline");
    assertEquals(updated.code, 0, updated.output);
    await run({ dir, cargo, read, baseline });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("selectCargoGraph - native parent downgrade permits an aged child and retains an independent upgrade", async () => {
  await withCargoGraph(async ({ dir, cargo, read, baseline }) => {
    const result = await selectCargoGraph({ baseline, hours: 24, now: NOW, maxAttempts: 16 }, {
      readLock: read,
      writeLock: (text) => Deno.writeTextFile(`${dir}/Cargo.lock`, text),
      resolve: (name, version, precise) => cargo("update", "--offline", "-p", `${name}@${version}`, "--precise", precise),
      versions: (name) => Promise.resolve({
        "1.0.0": { publishedAt: OLD, yanked: false },
        "1.1.0": { publishedAt: name === "child" ? YOUNG : OLD, yanked: false },
      }),
      qualify: () => Promise.resolve({ success: true, message: "verified graph" }),
    });
    assertEquals(result.kind, "qualified");
    assertEquals(parseCargoLockInventory(await read()).packages.map((p) => `${p.name}@${p.version}`),
      ["child@1.0.0", "independent@1.1.0", "parent@1.0.0"]);
  });
});

Deno.test("selectCargoGraph - yanked-only predecessors are exhausted, registry errors stay unknown", async () => {
  for (const unknown of [false, true]) {
    await withCargoGraph(async ({ dir, cargo, read, baseline }) => {
      const result = await selectCargoGraph({ baseline, hours: 72, now: NOW, maxAttempts: 16 }, {
        readLock: read, writeLock: (text) => Deno.writeTextFile(`${dir}/Cargo.lock`, text),
        resolve: (name, version, precise) => cargo("update", "--offline", "-p", `${name}@${version}`, "--precise", precise),
        versions: (name): Promise<Record<string, RegistryVersionInfo>> => unknown
          ? Promise.reject(new Error("registry HTTP 503"))
          : Promise.resolve({
            "1.0.0": { publishedAt: OLD, yanked: name === "child" },
            "1.1.0": { publishedAt: name === "child" ? YOUNG : OLD, yanked: false },
          }),
        qualify: () => Promise.resolve({ success: true, message: "verified graph" }),
      });
      assertEquals(result.kind, unknown ? "unknown" : "exhausted");
      assertStringIncludes(result.reason, unknown ? "registry HTTP 503" : "eligible graph");
      assertEquals(parseCargoLockInventory(await read()).packages.find((p) => p.name === "child")?.version, "1.1.0");
    });
  }
});
