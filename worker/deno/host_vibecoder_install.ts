/** Install a validated host executable without modifying the previous one on failure. */
import { join, resolve } from "node:path";
import { installConsoleRedaction } from "./lib/console_redaction.ts";
import { redactSecrets } from "./lib/secret_redaction.ts";
import {
  packageVersion,
  stableVersion,
} from "./lib/host_vibecoder_metadata.ts";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function run(command: string, args: string[]) {
  return await new Deno.Command(command, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
}

async function reportsVersion(path: string, version: string): Promise<boolean> {
  try {
    const output = await run(path, ["--version"]);
    return output.success &&
      decode(output.stdout).replace(/\r?\n$/, "") === `vibecoder ${version}`;
  } catch (error) {
    if (
      error instanceof Deno.errors.NotFound ||
      error instanceof Deno.errors.PermissionDenied
    ) return false;
    throw error;
  }
}

export async function ensureHostVibecoder(
  checkout: string,
  binDirectory: string,
): Promise<string> {
  const base = resolve(checkout);
  const bin = resolve(binDirectory);
  const manifest = join(base, "container/vibecoder/Cargo.toml");
  const version = packageVersion(await Deno.readTextFile(manifest));
  const name = Deno.build.os === "windows" ? "vibecoder.exe" : "vibecoder";
  const installed = join(bin, name);
  try {
    if ((await Deno.stat(installed)).isDirectory) {
      throw new Error(
        `installation failed: destination is a directory: ${installed}`,
      );
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (await reportsVersion(installed, version)) return installed;

  const tools = JSON.parse(
    await Deno.readTextFile(join(base, "container/tools.json")),
  );
  const pins = tools.toolchains.filter((tool: { id: string }) =>
    tool.id === "rust"
  );
  if (pins.length !== 1) {
    throw new Error("expected one Rust pin in container/tools.json");
  }
  const rust = stableVersion(pins[0].version);
  for (const tool of ["rustc", "cargo"]) {
    let output;
    try {
      output = await run(tool, ["--version"]);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      throw new Error(
        `install ${tool} and the pinned Rust toolchain with a C linker before starting this host`,
      );
    }
    if (
      !output.success || decode(output.stdout).trim().split(/\s+/)[1] !== rust
    ) {
      throw new Error(
        `select Rust ${rust} (rustc and Cargo) and a C linker before starting this host: ${
          decode(output.stderr).trim() || decode(output.stdout).trim()
        }`,
      );
    }
  }
  await Deno.mkdir(bin, { recursive: true });
  const stage = await Deno.makeTempDir({
    dir: bin,
    prefix: ".vibecoder-build.",
  });
  try {
    const target = join(stage, "target");
    const build = await run("cargo", [
      "build",
      "--release",
      "--locked",
      "--manifest-path",
      manifest,
      "--target-dir",
      target,
    ]);
    // Keep stdout reserved for the installed path; preserve Cargo's diagnostics.
    if (build.stdout.length) {
      console.error(redactSecrets(decode(build.stdout)).trimEnd());
    }
    if (build.stderr.length) {
      console.error(redactSecrets(decode(build.stderr)).trimEnd());
    }
    if (!build.success) {
      throw new Error(
        `build failed; install Rust ${rust} and a C linker, then retry`,
      );
    }
    const candidate = join(target, "release", name);
    if (!await reportsVersion(candidate, version)) {
      throw new Error(`built executable did not report vibecoder ${version}`);
    }
    // Same-filesystem rename replaces the executable and its version together.
    await Deno.rename(candidate, installed);
  } finally {
    await Deno.remove(stage, { recursive: true });
  }
  return installed;
}

if (import.meta.main) {
  installConsoleRedaction();
  try {
    if (Deno.args.length !== 2) {
      throw new Error(
        "usage: host_vibecoder_install.ts checkout bin-directory",
      );
    }
    console.log(await ensureHostVibecoder(Deno.args[0]!, Deno.args[1]!));
  } catch (error) {
    console.error(
      `vibecoder: ${
        error instanceof Error ? error.message : error
      } (previous executable preserved)`,
    );
    Deno.exit(1);
  }
}
