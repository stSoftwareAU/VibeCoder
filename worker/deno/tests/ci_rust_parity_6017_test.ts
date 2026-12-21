import { assertEquals } from "@std/assert";
import { parse } from "@std/yaml/parse";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";

const ROOT = new URL("../../../", import.meta.url);
const READ_RUST = `set -euo pipefail
version="$(jq -er '.toolchains[] | select(.id == "rust") | .version' container/tools.json)"
echo "version=\${version}" >> "$GITHUB_OUTPUT"`;
const ASSERT_RUST = `set -euo pipefail
expected="$(jq -er '.toolchains[] | select(.id == "rust") | .version' container/tools.json)"
test "$(rustc --version | cut -d ' ' -f 2)" = "$expected"
test "$(cargo --version | cut -d ' ' -f 2)" = "$expected"
cargo clippy --version
rustfmt --version`;

type Step = Record<string, unknown>;

function rustProblems(text: string, marker: string): string[] {
  try {
    const doc = parse(text) as { jobs: Record<string, { steps?: Step[] }> };
    const problems: string[] = [];
    let count = 0;
    for (const job of Object.values(doc.jobs)) {
      for (const [i, step] of (job.steps ?? []).entries()) {
        if (
          typeof step.uses !== "string" ||
          !step.uses.startsWith("dtolnay/rust-toolchain@")
        ) continue;
        count++;
        const before = job.steps?.[i - 1];
        const after = job.steps?.[i + 1];
        const condition = `hashFiles('${marker}') != ''`;
        const withBlock = step.with as Record<string, unknown> | undefined;
        if (
          withBlock?.toolchain !== "${{ steps.rust.outputs.version }}" ||
          withBlock?.components !== "clippy,rustfmt"
        ) {
          problems.push(
            "Rust action must select the manifest output with clippy and rustfmt",
          );
        }
        if (
          before?.id !== "rust" || String(before?.run).trim() !== READ_RUST ||
          before?.if !== condition ||
          before?.["continue-on-error"] !== undefined
        ) {
          problems.push(
            "Rust version must be read from the manifest in this job",
          );
        }
        if (
          step.if !== condition || step["continue-on-error"] !== undefined ||
          after?.if !== condition ||
          String(after?.run).trim() !== ASSERT_RUST ||
          after?.["continue-on-error"] !== undefined
        ) {
          problems.push(
            "effective Rust must be asserted before cargo commands",
          );
        }
      }
    }
    if (count === 0) problems.push("no Rust installation was checked");
    return problems;
  } catch {
    return ["workflow YAML could not be checked"];
  }
}

function workflow(): string {
  return JSON.stringify({
    jobs: {
      audit: {
        steps: [
          { id: "rust", if: "hashFiles('Cargo.lock') != ''", run: READ_RUST },
          {
            uses: `dtolnay/rust-toolchain@${"a".repeat(40)}`,
            if: "hashFiles('Cargo.lock') != ''",
            with: {
              toolchain: "${{ steps.rust.outputs.version }}",
              components: "clippy,rustfmt",
            },
          },
          { if: "hashFiles('Cargo.lock') != ''", run: ASSERT_RUST },
        ],
      },
    },
  });
}

Deno.test("Rust CI parity rejects floating, wrong-source and unverified effective compilers", () => {
  const good = workflow();
  assertEquals(rustProblems(good, "Cargo.lock"), []);
  for (
    const [old, replacement, expected] of [
      [
        "${{ steps.rust.outputs.version }}",
        "stable",
        "Rust action must select the manifest output with clippy and rustfmt",
      ],
      [
        "container/tools.json",
        "other/tools.json",
        "Rust version must be read from the manifest in this job",
      ],
      [
        "clippy,rustfmt",
        "rustfmt",
        "Rust action must select the manifest output with clippy and rustfmt",
      ],
      [
        "cargo clippy --version",
        "echo cargo clippy --version",
        "effective Rust must be asserted before cargo commands",
      ],
    ]
  ) {
    assertEquals(rustProblems(good.replace(old!, replacement!), "Cargo.lock"), [
      expected,
    ]);
  }
  assertEquals(rustProblems("jobs: {}", "Cargo.lock"), [
    "no Rust installation was checked",
  ]);
  assertEquals(rustProblems("jobs: [", "Cargo.lock"), [
    "workflow YAML could not be checked",
  ]);
});

Deno.test("local Rust workflows select and assert the container toolchain", async () => {
  for (
    const [file, marker] of [["cargo-audit.yml", "Cargo.lock"], [
      "cargo-upgrade.yml",
      "Cargo.toml",
    ]]
  ) {
    const text = await Deno.readTextFile(
      new URL(`.github/workflows/${file}`, ROOT),
    );
    assertEquals(rustProblems(text, marker!), [], file);
  }
});

Deno.test("generated Rust workflows use the container compiler rather than floating stable", async () => {
  const manifest = JSON.parse(
    await Deno.readTextFile(new URL("container/tools.json", ROOT)),
  );
  const version =
    manifest.toolchains.find((t: { id: string }) => t.id === "rust").version;
  let checked = 0;
  for (const spec of WORKFLOW_SPECS) {
    const doc = parse(spec.template) as {
      jobs?: Record<string, { steps?: Step[] }>;
    };
    for (const job of Object.values(doc.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (
          typeof step.uses === "string" &&
          step.uses.startsWith("dtolnay/rust-toolchain@")
        ) {
          checked++;
          assertEquals(
            (step.with as Record<string, unknown>).toolchain,
            version,
            spec.id,
          );
        }
      }
    }
  }
  assertEquals(checked, 4);
});

Deno.test("generated Rust coverage pins its separately installed tool", () => {
  let checked = 0;
  for (const spec of WORKFLOW_SPECS) {
    const doc = parse(spec.template) as {
      jobs?: Record<string, { steps?: Step[] }>;
    };
    for (const job of Object.values(doc.jobs ?? {})) {
      for (const step of job.steps ?? []) {
        if (
          typeof step.uses !== "string" ||
          !step.uses.startsWith("taiki-e/install-action@")
        ) continue;
        checked++;
        assertEquals(
          (step.with as Record<string, unknown>).tool,
          "cargo-llvm-cov@0.9.4",
        );
      }
    }
  }
  assertEquals(checked, 1);
});
