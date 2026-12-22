/**
 * Regression guards for the GitHub Actions hardening batch (Issues #4395,
 * #4403, #4404): the workflow YAML must keep the properties the gap
 * analysis (#4377) found missing, and the toolchain versions the workflows
 * install must come from the repository's single source of truth.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assert, assertEquals } from "@std/assert";

const REPO_ROOT = new URL("../../../", import.meta.url);

async function workflowFiles(): Promise<Array<{ name: string; text: string }>> {
  const dir = new URL(".github/workflows/", REPO_ROOT);
  const out: Array<{ name: string; text: string }> = [];
  for await (const entry of Deno.readDir(dir)) {
    if (!entry.isFile || !/\.ya?ml$/.test(entry.name)) continue;
    out.push({
      name: entry.name,
      text: await Deno.readTextFile(new URL(entry.name, dir)),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

Deno.test("workflows - every actions/checkout step sets persist-credentials: false (Issue #4395, GHA-SECRETS-009)", async () => {
  let checkouts = 0;
  for (const { name, text } of await workflowFiles()) {
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (!/^\s*-?\s*uses: actions\/checkout@/.test(line)) return;
      checkouts++;
      // The step's `with:` block follows within a few lines; look ahead
      // until the next step (`- `) at the same indent.
      const indent = line.search(/\S/);
      const window: string[] = [];
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j] ?? "";
        if (l.trim() === "") continue;
        const ind = l.search(/\S/);
        if (ind <= indent && l.trim().startsWith("- ")) break;
        if (ind < indent) break;
        window.push(l.trim());
      }
      assert(
        window.some((w) => /^persist-credentials:\s*false$/.test(w)),
        `${name}:${i + 1} checkout without persist-credentials: false`,
      );
    });
  }
  assert(checkouts >= 12, `expected the 12 checkout steps, saw ${checkouts}`);
});

Deno.test("workflows - toolchains are installed from the version files, never a floating range (Issue #4403, GHA-SUPPLY-019)", async () => {
  for (const { name, text } of await workflowFiles()) {
    assert(
      !/deno-version:\s*v?\d+\.x/.test(text),
      `${name}: floating deno-version`,
    );
    assert(
      !/node-version:\s*["']?lts/.test(text),
      `${name}: floating node-version`,
    );
    if (/setup-deno@/.test(text)) {
      assert(
        /deno-version-file:\s*\.deno-version/.test(text),
        `${name}: setup-deno must read .deno-version`,
      );
    }
    if (/setup-node@/.test(text)) {
      assert(
        /node-version-file:\s*\.node-version/.test(text),
        `${name}: setup-node must read .node-version`,
      );
    }
  }
});

Deno.test(".deno-version / .node-version - agree with the container image's pins (Issue #4403)", async () => {
  const denoVersion =
    (await Deno.readTextFile(new URL(".deno-version", REPO_ROOT))).trim();
  const nodeVersion =
    (await Deno.readTextFile(new URL(".node-version", REPO_ROOT))).trim();
  const containerfile = await Deno.readTextFile(
    new URL("container/Containerfile", REPO_ROOT),
  );
  const denoImage = containerfile.match(
    // The reference is registry-qualified for Podman (Issue #728).
    /^ARG DENO_IMAGE="[^"]*denoland\/deno:bin-([0-9.]+)@/m,
  )?.[1];
  const nodeArg = containerfile.match(/^ARG NODE_VERSION="([0-9.]+)"/m)?.[1];
  assertEquals(
    denoVersion,
    denoImage,
    ".deno-version must match the image's Deno",
  );
  assertEquals(
    nodeVersion,
    nodeArg,
    ".node-version must match the image's Node",
  );
  assert(
    /^\d+\.\d+\.\d+$/.test(denoVersion) && /^\d+\.\d+\.\d+$/.test(nodeVersion),
  );
});

Deno.test("workflows - container images carry a tag beside the digest, artefacts a retention window, caches an exact key (Issues #4403, #4404)", async () => {
  for (const { name, text } of await workflowFiles()) {
    for (const m of text.matchAll(/^\s*image:\s*(\S+)/gm)) {
      const ref = m[1] ?? "";
      if (!ref.includes("@sha256:")) continue;
      assert(
        /:[^@/]+@sha256:/.test(ref),
        `${name}: bare digest without a tag: ${ref}`,
      );
    }
    for (
      const m of text.matchAll(
        /uses: actions\/upload-(?:pages-)?artifact@[^\n]*\n((?:[ \t]+[^\n]*\n)+)/g,
      )
    ) {
      assert(
        /retention-days:\s*\d+/.test(m[1] ?? ""),
        `${name}: artefact upload without retention-days`,
      );
    }
    assert(
      !/restore-keys:/.test(text),
      `${name}: prefix restore-keys let a poisoned cache be selected`,
    );
  }
});

Deno.test("workflows - every setup-deno step is followed by the exact-key Deno module cache (Issue #2619)", async () => {
  // SIMPLE-ON-PURPOSE: container-build.yml is outside #2619's audited job list — upgrade when an audit names it.
  const exempt = new Set(["container-build.yml"]);
  const workerKey =
    "key: deno-${{ runner.os }}-${{ hashFiles('worker/deno/deno.lock') }}";
  let guarded = 0;
  for (const { name, text } of await workflowFiles()) {
    if (exempt.has(name)) continue;
    const key = name === "dependency-audit.yml"
      ? "key: deno-browser-v2-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('worker/deno/deno.lock', 'container/deno-seed/deno.lock') }}"
      : workerKey;
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (!/^\s*uses: denoland\/setup-deno@/.test(line)) return;
      guarded++;
      // The next step (`- name:` / `- uses:`) must be the cache step.
      const next = lines.findIndex((l, j) => j > i && /^\s*- /.test(l));
      assert(next > 0, `${name}:${i + 1} setup-deno is the last step`);
      const step: string[] = [];
      for (let j = next + 1; j < lines.length; j++) {
        const l = lines[j] ?? "";
        if (/^\s*- /.test(l) || /^\S/.test(l) || /^ {2}\S/.test(l)) break;
        step.push(l.trim());
      }
      step.unshift((lines[next] ?? "").trim());
      assert(
        step.some((s) =>
          /uses: actions\/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9(?:\s+#.*)?$/
            .test(s)
        ),
        `${name}:${
          i + 1
        } setup-deno not followed by the pinned actions/cache step`,
      );
      assert(
        step.includes("path: ~/.cache/deno"),
        `${name}:${i + 1} cache path`,
      );
      assert(step.includes(key), `${name}:${i + 1} cache key`);
      assert(
        !step.some((s) => s.startsWith("restore-keys:")),
        `${name}:${i + 1} restore-keys`,
      );
    });
  }
  assert(guarded >= 11, `expected 11 setup-deno steps, saw ${guarded}`);
});

/** Splits workflow YAML into its `      - ` steps (six-space indent). */
function stepsOf(text: string): string[] {
  return text.split(/^(?=\s{6}- )/m).filter((s) => /^\s{6}- /.test(s));
}

Deno.test("workflows - cargo-upgrade and cargo-audit skip every Rust step while the root manifest is absent (PR #4686 review)", async () => {
  const guards: Record<string, string> = {
    "cargo-upgrade.yml": "hashFiles('Cargo.toml') != ''",
    "cargo-audit.yml": "hashFiles('Cargo.lock') != ''",
  };
  const files = new Map(
    (await workflowFiles()).map((f) => [f.name, f.text] as const),
  );
  for (const [name, guard] of Object.entries(guards)) {
    const text = files.get(name);
    assert(text !== undefined, `${name} is missing`);
    let guarded = 0;
    for (const step of stepsOf(text)) {
      // Checkout is the only Rust-free step; everything else needs the file.
      if (/uses: actions\/checkout@/.test(step)) continue;
      assert(
        step.includes(`if: ${guard}`),
        `${name}: step lacks \`if: ${guard}\`:\n${step}`,
      );
      guarded++;
    }
    assert(guarded >= 3, `${name}: expected at least 3 guarded steps`);
  }
});
