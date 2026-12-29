import { assertEquals } from "@std/assert";
import { parse } from "@std/yaml/parse";

type Job = Record<string, unknown>;
function matrixProblems(job: Job | undefined): string[] {
  if (!job) return ["missing provider variant build job"];
  const strategy = job.strategy as
    | { "fail-fast"?: boolean; matrix?: unknown }
    | undefined;
  if (
    JSON.stringify(strategy?.matrix) !== JSON.stringify({
      arch: ["amd64", "arm64"],
    })
  ) return ["provider variants must build on both native architectures"];
  if (
    strategy?.["fail-fast"] !== false || job.if !== undefined ||
    job["continue-on-error"] !== undefined
  ) {
    return ["both provider build results must be required"];
  }
  if (
    job.needs !== "changes" ||
    job["runs-on"] !==
      "${{ matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-latest' }}" ||
    JSON.stringify(job.env) !==
      JSON.stringify({
        IMAGE_CHANGED: "${{ needs.changes.outputs.image }}",
        ARCH: "${{ matrix.arch }}",
      })
  ) {
    return [
      "provider variant builds must use the native matrix and image-change gate",
    ];
  }
  return [];
}

const workflow = parse(
  await Deno.readTextFile(
    new URL("../../../.github/workflows/container-build.yml", import.meta.url),
  ),
) as { jobs: Record<string, Job> };

Deno.test("provider variant CI builds use native AMD64 and ARM64 runners", () => {
  assertEquals(matrixProblems(workflow.jobs["provider-variants"]), []);
});

Deno.test("provider variant validator refuses missing or incomplete architecture coverage", () => {
  assertEquals(matrixProblems(undefined), [
    "missing provider variant build job",
  ]);
  const good = {
    needs: "changes",
    "runs-on":
      "${{ matrix.arch == 'arm64' && 'ubuntu-24.04-arm' || 'ubuntu-latest' }}",
    env: {
      IMAGE_CHANGED: "${{ needs.changes.outputs.image }}",
      ARCH: "${{ matrix.arch }}",
    },
    strategy: {
      "fail-fast": false,
      matrix: {
        arch: ["amd64", "arm64"],
      },
    },
  };
  assertEquals(matrixProblems(good), []);
  for (
    const arch of [["amd64"], ["arm64"], ["amd64", "amd64"]]
  ) {
    assertEquals(
      matrixProblems({ ...good, strategy: { matrix: { arch } } }),
      ["provider variants must build on both native architectures"],
    );
  }
  for (
    const extra of [{ if: false }, { "continue-on-error": true }, {
      strategy: { ...good.strategy, "fail-fast": true },
    }]
  ) {
    assertEquals(matrixProblems({ ...good, ...extra }), [
      "both provider build results must be required",
    ]);
  }
  assertEquals(
    matrixProblems({
      ...good,
      strategy: {
        ...good.strategy,
        matrix: { ...good.strategy.matrix, exclude: [{ arch: "arm64" }] },
      },
    }),
    ["provider variants must build on both native architectures"],
  );
  assertEquals(matrixProblems({ ...good, "runs-on": "ubuntu-latest" }), [
    "provider variant builds must use the native matrix and image-change gate",
  ]);
});

// The complete canonical build block is checked, so a wrapper cannot skip a required command.
const EXPECTED_BUILD = `set -euo pipefail
definition="$RUNNER_TEMP/provider-variants.Containerfile"
deno run --frozen --lock=worker/deno/deno.lock \\
  --allow-read --allow-write --allow-env \\
  worker/deno/mod.ts strip-containerfile --out "$definition"
providers="$(jq -er '.providers | map(.id) | join(",")' container/tools.json)"
image="vibe-coder:all-providers-\${ARCH}"
docker build --pull --no-cache -f "$definition" \\
  --build-arg "AGENT_PROVIDERS=\${providers}" \\
  --iidfile "$RUNNER_TEMP/image-id-\${ARCH}.txt" --tag "$image" container/
report="$RUNNER_TEMP/provider-versions-\${ARCH}.txt"
printf 'architecture=%s\\nimage_config_id=%s\\n' "$ARCH" \\
  "$(cat "$RUNNER_TEMP/image-id-\${ARCH}.txt")" > "$report"
stamped="$(docker run --rm --network none --entrypoint bash "$image" \\
  -c 'printf "%s" "\${VIBE_IMAGE_AGENT_PROVIDERS}"' < /dev/null)"
test "$stamped" = "$providers"
inventory="$(jq -er '.providers[] | "\\(.id) \\(.binary) \\(.version)"' container/tools.json)"
while read -r id binary version; do
  reported="$(docker run --rm --network none --entrypoint "$binary" "$image" --version < /dev/null)"
  printf '%s: %s\\n' "$id" "$reported" >> "$report"
  if [[ "$reported" != *"$version"* ]]; then
    echo "FAILED: $binary reports $reported, expected $version" >&2
    exit 1
  fi
done <<< "$inventory"
docker run --rm --network none --entrypoint codex-code-mode-host "$image" --help < /dev/null > /dev/null
cat "$report"`;

function buildProblems(job: Job): string[] {
  const steps = Array.isArray(job.steps)
    ? job.steps as Record<string, unknown>[]
    : [];
  const step = steps.find((item) =>
    item.name === "Build and verify every provider together"
  );
  if (
    !step || step.if !== "env.IMAGE_CHANGED == 'true'" ||
    Object.keys(step).some((key) => !["name", "if", "run"].includes(key)) ||
    String(step.run).replaceAll("\r\n", "\n").trim() !== EXPECTED_BUILD
  ) {
    return [
      "provider build must retain the complete fresh build, inventory and version verification",
    ];
  }
  return [];
}

Deno.test("provider variant CI keeps the fresh build and complete provider verification", () => {
  const job = workflow.jobs["provider-variants"]!;
  assertEquals(buildProblems(job), []);
  const good = structuredClone(job);
  const step = (good.steps as Record<string, unknown>[]).find((item) =>
    item.name === "Build and verify every provider together"
  )!;
  for (
    const [old, replacement] of [
      ["--no-cache", ""],
      ["--pull", ""],
      ["--build-arg", "--label"],
      ["map(.id)", "map(.id) | .[0:1]"],
      ['--entrypoint "$binary"', "--entrypoint echo"],
      ['test "$stamped" = "$providers"', "true"],
      ['"$reported" != *"$version"*', "false"],
      ["--entrypoint codex-code-mode-host", "--entrypoint echo"],
    ]
  ) {
    const modified = structuredClone(good);
    const target = (modified.steps as Record<string, unknown>[]).find((item) =>
      item.name === step.name
    )!;
    target.run = String(step.run).replace(old!, replacement!);
    assertEquals(buildProblems(modified), [
      "provider build must retain the complete fresh build, inventory and version verification",
    ], old);
  }
  for (
    const run of [
      "if false; then\n" + String(step.run) + "\nfi",
      "# " + String(step.run).replaceAll("\n", "\n# "),
      " ".repeat(50_000),
    ]
  ) {
    const modified = structuredClone(good);
    (modified.steps as Record<string, unknown>[]).find((item) =>
      item.name === step.name
    )!.run = run;
    assertEquals(buildProblems(modified), [
      "provider build must retain the complete fresh build, inventory and version verification",
    ]);
  }
});

/** The step that runs one provider's worker adapter against the built image. */
function adapterProblems(
  job: Job,
  name: string,
  script: string,
  cli: string,
): string[] {
  const steps = job.steps as Record<string, unknown>[];
  const at = (wanted: string) =>
    steps.findIndex((item) => item.name === wanted);
  const index = at(name);
  const step = steps[index];
  return step && index > at("Build and verify every provider together") &&
      step.if === "env.IMAGE_CHANGED == 'true'" &&
      Object.keys(step).sort().join() === "if,name,run" &&
      String(step.run).trim() ===
        `set -euo pipefail\n.github/scripts/${script} "vibe-coder:all-providers-\${ARCH}"`
    ? []
    : [`the built ${cli} CLI must be exercised through the worker's adapter`];
}

for (
  const [cli, script] of [
    ["Gemini", "gemini-containment-smoke.sh"],
    ["Codex", "codex-provider-smoke.sh"],
  ] as const
) {
  Deno.test(`provider variant CI exercises the real ${cli} CLI on both architectures`, () => {
    const job = workflow.jobs["provider-variants"]!;
    const name = `Verify the ${cli} adapter against the real CLI offline`;
    assertEquals(adapterProblems(job, name, script, cli), []);
    for (
      const change of [
        undefined,
        { "continue-on-error": true },
        { run: "true" },
        { if: "false" },
      ]
    ) {
      const altered = structuredClone(job);
      const steps = altered.steps as Record<string, unknown>[];
      altered.steps = steps.flatMap((step) =>
        step.name !== name ? [step] : change ? [{ ...step, ...change }] : []
      );
      assertEquals(adapterProblems(altered, name, script, cli), [
        `the built ${cli} CLI must be exercised through the worker's adapter`,
      ]);
    }
  });
}

Deno.test("provider variant CI self-checks every tool and records OS packages on both architectures", () => {
  const steps = workflow.jobs["provider-variants"]!.steps as Record<
    string,
    unknown
  >[];
  const step = steps.find((item) =>
    item.name === "Check every pinned tool and record the OS packages"
  )!;
  assertEquals(Object.keys(step).sort(), ["if", "name", "run"]);
  assertEquals(step.if, "env.IMAGE_CHANGED == 'true'");
  const run = String(step.run);
  assertEquals(run.startsWith("set -euo pipefail\n"), true);
  assertEquals(
    run.includes("mod.ts toolchain-selfcheck --base-dir /workspace"),
    true,
  );
  assertEquals(run.includes("--entrypoint dpkg-query"), true);
  assertEquals(run.includes("|| true"), false);
});

function evidenceProblems(job: Job): string[] {
  const step = (job.steps as Record<string, unknown>[]).find((item) =>
    item.name === "Upload provider build evidence"
  );
  const inputs = step?.with as Record<string, unknown> | undefined;
  return typeof step?.uses === "string" &&
      step.uses.startsWith("actions/upload-artifact@") &&
      !Object.keys(step).some((key) =>
        !["name", "if", "uses", "with"].includes(key)
      ) &&
      step?.if === "env.IMAGE_CHANGED == 'true'" &&
      inputs?.name === "provider-variants-${{ matrix.arch }}" &&
      inputs?.path ===
        "${{ runner.temp }}/provider-versions-${{ matrix.arch }}.txt\n${{ runner.temp }}/image-id-${{ matrix.arch }}.txt\n${{ runner.temp }}/os-packages-${{ matrix.arch }}.txt\n" &&
      inputs?.["if-no-files-found"] === "error" &&
      inputs?.["retention-days"] === 14
    ? []
    : [
      "provider build evidence must include versions, image IDs and OS packages for its architecture",
    ];
}

Deno.test("provider build evidence refuses missing or mismatched artefacts", () => {
  const job = workflow.jobs["provider-variants"]!;
  assertEquals(evidenceProblems(job), []);
  for (
    const change of [{ path: "." }, { "if-no-files-found": "warn" }, {
      name: "shared",
    }]
  ) {
    const altered = structuredClone(job);
    const step = (altered.steps as Record<string, unknown>[]).find((item) =>
      item.name === "Upload provider build evidence"
    )!;
    Object.assign(step.with as Record<string, unknown>, change);
    assertEquals(evidenceProblems(altered), [
      "provider build evidence must include versions, image IDs and OS packages for its architecture",
    ]);
  }
});
