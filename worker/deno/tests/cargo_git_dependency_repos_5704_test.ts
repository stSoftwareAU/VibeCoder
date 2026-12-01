/**
 * Cargo git dependencies the babysitter agent's read-only token must reach
 * (Issue #5704).
 */
import { assertEquals } from "@std/assert";
import {
  cargoGitDependencyRepos,
  readCargoGitDependencyRepos,
} from "../lib/cargo_git_dependency_repos.ts";

Deno.test("Cargo.lock git sources of the same owner are named once", () => {
  const lock = [
    "[[package]]",
    'name = "grq-policy"',
    'source = "git+https://github.com/stSoftwareAU/GRQ-AutoTrader?rev=89eb4ac#89eb4ac"',
    "[[package]]",
    'name = "grq-broker"',
    'source = "git+https://github.com/stSoftwareAU/GRQ-AutoTrader.git#89eb4ac"',
    "[[package]]",
    'name = "serde"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    "[[package]]",
    'name = "outsider"',
    'source = "git+https://github.com/someone-else/lib#abc"',
  ].join("\n");
  assertEquals(cargoGitDependencyRepos([lock], "stsoftwareau"), [
    "stSoftwareAU/GRQ-AutoTrader",
  ]);
});

Deno.test("Cargo.toml git = entries count; other GitHub URLs do not", () => {
  const toml = [
    "[package]",
    'repository = "https://github.com/owner/self"',
    'homepage = "https://github.com/owner/elsewhere"',
    "[dependencies]",
    'dep = { git = "https://github.com/owner/dep", rev = "1" }',
    'ssh-dep = { git = "ssh://git@github.com/owner/ssh-dep.git" }',
  ].join("\n");
  assertEquals(cargoGitDependencyRepos([toml], "owner"), [
    "owner/dep",
    "owner/ssh-dep",
  ]);
});

Deno.test("a clone with no cargo project names no dependency", async () => {
  const dir = await Deno.makeTempDir();
  try {
    assertEquals(await readCargoGitDependencyRepos(dir, "owner"), []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("nested cargo projects' manifests and locks are read", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${dir}/crates/tool`, { recursive: true });
    await Deno.writeTextFile(`${dir}/crates/tool/Cargo.toml`, "[package]\n");
    await Deno.writeTextFile(
      `${dir}/crates/tool/Cargo.lock`,
      'source = "git+https://github.com/owner/private-dep#1"\n',
    );
    assertEquals(await readCargoGitDependencyRepos(dir, "owner"), [
      "owner/private-dep",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
