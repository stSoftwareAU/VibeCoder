/**
 * Tests for the workflow_setup prompt's canonical gitleaks example
 * (Issue #596, parent #566).
 *
 * Two paths produce a repository's `gitleaks.yml`: the deterministic
 * template in `worker/deno/lib/workflow_definitions.ts`, and the
 * LLM-authored setup run driven by `prompts/workflow_setup/`. The prompt
 * once taught the pre-#594 pattern — `gitleaks-action@v2`, no
 * `pull_request` branch filter and an optional licence fallback — so an
 * LLM-authored copy reintroduced the milestone-PR gap #594 closed in the
 * template.
 *
 * The prompt now reproduces the refreshed canonical template verbatim, so the
 * two paths cannot disagree. The tests below parse the prompt's canonical
 * example as YAML and assert against the *behaviour* it declares (branch
 * matching via the fleet's own matcher, both PR scan stages, SHA pins) rather
 * than grepping prose.
 *
 * Australian English throughout (behaviour, organisation, licence).
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";
import { loadPrompt } from "../lib/prompt_manager.ts";
import { WORKFLOW_SPECS } from "../lib/workflow_definitions.ts";
import { anyBranchMatches } from "../lib/workflow_branch_glob.ts";
import containerTools from "../../../container/tools.json" with {
  type: "json",
};

const PROMPTS_DIR = new URL("../../../prompts", import.meta.url).pathname;

/** Representative milestone branch (Issue #1300: `milestone/<slug>`). */
const MILESTONE_SAMPLE_BRANCH = "milestone/example";

/** The five placeholders `workflow_setup` declares as required. */
const REQUIRED_PLACEHOLDERS = [
  "REPO",
  "LANGUAGES",
  "MISSING_WORKFLOWS",
  "DEFAULT_BRANCH",
  "EXISTING_WORKFLOWS",
];

async function loadWorkflowSetup(): Promise<string> {
  const result = await loadPrompt("workflow_setup", PROMPTS_DIR);
  assert(result.ok, "workflow_setup failed to load");
  if (!result.ok) throw new Error("workflow_setup failed to load");
  return result.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The canonical gitleaks template the deterministic path emits. */
function gitleaksTemplate(): string {
  const spec = WORKFLOW_SPECS.find((s) => s.id === "gitleaks");
  assert(spec !== undefined, "gitleaks spec missing");
  return spec!.template;
}

/**
 * Extract the YAML inside the prompt's `gitleaks-canonical` example.
 *
 * The prompt is the LLM's copy-source, so what it actually teaches is this
 * block — not the prose around it.
 */
function canonicalGitleaksExample(prompt: string): string {
  const example = /<example name="gitleaks-canonical">([\s\S]*?)<\/example>/
    .exec(prompt)?.[1];
  assert(
    example !== undefined,
    "the prompt must keep a `gitleaks-canonical` worked example",
  );
  const fence = /```ya?ml\n([\s\S]*?)```/.exec(example)?.[1];
  assert(
    fence !== undefined,
    "the gitleaks example must contain a YAML fence",
  );
  return fence;
}

/** Read `on.pull_request.branches` from a rendered workflow. */
function pullRequestBranches(workflow: string): unknown {
  const parsed = parseYaml(workflow);
  assert(isRecord(parsed), "example did not parse as a YAML mapping");
  // `@std/yaml` keeps `on` as a string key (YAML 1.2); a 1.1 parser would
  // coerce it to the boolean `true`, so both spellings are read.
  const onBlock = "on" in parsed ? parsed["on"] : parsed["true"];
  assert(isRecord(onBlock), "example has no `on:` mapping");
  const pullRequest = onBlock["pull_request"];
  assert(isRecord(pullRequest), "example has no `on.pull_request:` mapping");
  return pullRequest["branches"];
}

// --- Loading contract ---

Deno.test("workflow_setup - carries every required placeholder", async () => {
  const body = await loadWorkflowSetup();
  for (const placeholder of REQUIRED_PLACEHOLDERS) {
    assertStringIncludes(
      body,
      `{{${placeholder}}}`,
      `the template must substitute {{${placeholder}}} or prompt-manager ` +
        "validation rejects it",
    );
  }
});

// --- Gap 1: the branch filter must reach milestone PRs ---

Deno.test("workflow_setup - the canonical example filters on milestone branches", async () => {
  const branches = pullRequestBranches(
    canonicalGitleaksExample(await loadWorkflowSetup()),
  );
  assert(
    Array.isArray(branches),
    "the example must declare an explicit pull_request branch filter",
  );
  for (const branch of [MILESTONE_SAMPLE_BRANCH, "Develop", "main"]) {
    assert(
      anyBranchMatches(branches, branch),
      `example branch filter ${JSON.stringify(branches)} never matches ` +
        `${branch} — an LLM-authored copy would skip those PRs (Issue #596)`,
    );
  }
  assertNotEquals(
    JSON.stringify(branches),
    JSON.stringify(["*"]),
    'the example must not use `branches: ["*"]` — a GitHub `*` never ' +
      "matches a `/`, so milestone PRs go unscanned",
  );
});

Deno.test("workflow_setup - the prose forbids the bare star filter", async () => {
  const body = await loadWorkflowSetup();
  assertStringIncludes(
    body,
    '`["*"]`',
    "the template must name the forbidden bare-star filter explicitly",
  );
  assertStringIncludes(body, "milestone/*");
});

Deno.test("workflow_setup - installs the container Gitleaks artefact", async () => {
  const parsed = parseYaml(
    canonicalGitleaksExample(await loadWorkflowSetup()),
  ) as {
    jobs: {
      gitleaks: { steps: { name?: string; env?: Record<string, string> }[] };
    };
  };
  const install = parsed.jobs.gitleaks.steps.find((step) =>
    step.name === "Install gitleaks"
  );
  const pin = containerTools.toolchains.find((tool) => tool.id === "gitleaks")!;
  assertEquals(install?.env?.GITLEAKS_VERSION, pin.version);
  assertEquals(install?.env?.GITLEAKS_SHA256, pin.sha256.amd64);
});

Deno.test("workflow_setup - every uses: in the example is SHA-pinned", async () => {
  const usesLines = canonicalGitleaksExample(await loadWorkflowSetup())
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- uses:") || line.startsWith("uses:"));
  assertNotEquals(usesLines.length, 0, "expected at least one uses: line");
  for (const line of usesLines) {
    assertNotEquals(
      /uses:\s+\S+@([0-9a-f]{40})(\s|$)/i.exec(line),
      null,
      `example uses: line is not pinned to a 40-char SHA: "${line}" — a tag ` +
        "pin is hijackable (Issue #1756)",
    );
  }
});

Deno.test("workflow_setup - scans the complete PR without a licence condition", async () => {
  const parsed = parseYaml(
    canonicalGitleaksExample(await loadWorkflowSetup()),
  ) as {
    jobs: { gitleaks: { steps: Record<string, unknown>[] } };
  };
  const steps = parsed.jobs.gitleaks.steps;
  const checkout = steps.find((step) =>
    String(step.uses).startsWith("actions/checkout@")
  );
  assertEquals((checkout?.with as Record<string, unknown>)["fetch-depth"], 0);
  const scans = steps.filter((step) =>
    typeof step.run === "string" && step.run.includes("gitleaks git ")
  );
  assertEquals(scans.map((step) => step.name), [
    "Scan every commit in the pull request (base..head)",
    "Scan the merged result (refs/pull/N/merge)",
  ]);
  assertEquals(scans.map((step) => step.if), [undefined, undefined]);
});

Deno.test("workflow_setup - never triggers on pull_request_target", async () => {
  const body = await loadWorkflowSetup();
  assertFalse(
    canonicalGitleaksExample(body).includes("pull_request_target"),
    "the canonical example must not use pull_request_target",
  );
  assertStringIncludes(
    body,
    "pull_request_target",
    "the template must still tell the agent to avoid pull_request_target",
  );
});

// --- The two provisioning paths must not disagree ---

Deno.test("workflow_setup - the example is the canonical template", async () => {
  const fromPrompt = parseYaml(
    canonicalGitleaksExample(await loadWorkflowSetup()),
  );
  const fromTemplate = parseYaml(gitleaksTemplate());
  assertEquals(
    fromPrompt,
    fromTemplate,
    "the LLM setup path and the deterministic template must emit the same " +
      "gitleaks workflow — refresh the template and the workflow_setup " +
      "prompt together (Issue #596)",
  );
});
