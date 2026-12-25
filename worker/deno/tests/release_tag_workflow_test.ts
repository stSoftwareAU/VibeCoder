/**
 * Tests for `.github/workflows/release-tag.yml` (Issue #627): every merge
 * to `main` is tagged with the next semver — major, minor or patch decided
 * by what the merge changed — so a frozen host has released versions to pin
 * to.
 *
 * The trigger only exists post-merge, so the workflow structure is
 * asserted from the parsed YAML (not source text), and the plumbing
 * between git and the increment script is exercised against a real
 * throwaway repository.
 *
 * Issue #5677: the manifest is minted, then attested (SLSA build provenance,
 * with job-scoped `id-token` and `attestations` grants), then published; the
 * `provenanceProblems` checker pins that order and those grants.
 *
 * Uses Australian English throughout (behaviour, colour, organisation).
 */

import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import { assert, assertEquals } from "@std/assert";
import { parse as parseYaml } from "@std/yaml/parse";

/** Resolve the repository root (three levels up from worker/deno/tests/). */
function repoRoot(): string {
  const thisDir = new URL(".", import.meta.url).pathname;
  return thisDir.replace(/worker\/deno\/tests\/$/, "");
}

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  if?: string;
  "continue-on-error"?: boolean | string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  environment?: string;
  "runs-on"?: string;
  "timeout-minutes"?: number;
  permissions?: Record<string, string>;
  steps?: Step[];
}
interface ReleaseTagWorkflow {
  on?: { push?: { branches?: string[] } };
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs?: Record<string, Job>;
}

async function loadWorkflow(): Promise<ReleaseTagWorkflow> {
  const path = `${repoRoot()}.github/workflows/release-tag.yml`;
  return parseYaml(await Deno.readTextFile(path)) as ReleaseTagWorkflow;
}

function tagJob(wf: ReleaseTagWorkflow): Job {
  const job = wf.jobs?.tag;
  assert(job, "release-tag.yml must define the `tag` job");
  return job;
}

Deno.test("release-tag.yml - every job is bound to the production Environment, which admits only main (Issue #6056)", async () => {
  const wf = await loadWorkflow();
  assertEquals(
    Object.entries(wf.jobs ?? {}).map(([name, job]) => [name, job.environment]),
    [["tag", "production"]],
  );
});

Deno.test("release-tag.yml - fires on a push to main, nothing else", async () => {
  const wf = await loadWorkflow();
  // `on:` is the YAML boolean `true` unless quoted, so read it either way.
  const triggers = (wf.on ?? (wf as Record<string, unknown>)["true"]) as {
    push?: { branches?: string[] };
  };
  assertEquals(Object.keys(triggers), ["push"]);
  assertEquals(triggers.push?.branches, ["main"]);
});

Deno.test("release-tag.yml - only the tagging job holds the write grants", async () => {
  const wf = await loadWorkflow();
  assertEquals(wf.permissions, { contents: "read" });
  assertEquals(tagJob(wf).permissions, {
    contents: "write",
    "id-token": "write",
    attestations: "write",
  });
});

Deno.test("release-tag.yml - concurrent pushes serialise rather than cancel", async () => {
  const wf = await loadWorkflow();
  assert(wf.concurrency?.group, "a concurrency group is required");
  // Cancelling would drop the tag for a merge that has already landed.
  assertEquals(wf.concurrency?.["cancel-in-progress"], false);
});

Deno.test("release-tag.yml - the checkout is SHA-pinned, tag-complete and credential-free", async () => {
  const steps = tagJob(await loadWorkflow()).steps ?? [];
  const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
  assert(checkout, "the job must check the repository out");
  const ref = checkout.uses?.split("@")[1] ?? "";
  assert(/^[0-9a-f]{40}$/.test(ref), `checkout is not SHA-pinned: ${ref}`);
  // A shallow clone would hide the newest tag from the version selection.
  assertEquals(checkout.with?.["fetch-depth"], 0);
  assertEquals(checkout.with?.["persist-credentials"], false);
});

Deno.test("release-tag.yml - the tag is created only when the plan says so", async () => {
  const steps = tagJob(await loadWorkflow()).steps ?? [];
  const plan = steps.find((s) => s.id === "plan");
  assert(plan, "the job must plan the tag before creating it");
  assert(
    plan.run?.includes(".github/scripts/next-release-tag.sh"),
    "the plan step must use the tested increment script",
  );
  assert(
    plan.run?.includes("GITHUB_OUTPUT"),
    "the plan must be published as step outputs",
  );
  const create = steps.find((s) => s.run?.includes("git/refs"));
  assert(create, "the job must create the tag ref");
  assertEquals(create.if, "steps.plan.outputs.should_tag == 'true'");
  // The tag name reaches the shell through the environment; interpolating
  // it into the script body is the template-injection shape.
  assertEquals(create.env?.["TAG"], "${{ steps.plan.outputs.tag }}");
  assert(
    !create.run?.includes("${{"),
    "no ${{ }} expansion may appear inside a run: body",
  );
});

Deno.test("release-tag.yml - the plan reads the checkout and the merge commit, nothing hand-edited", async () => {
  const steps = tagJob(await loadWorkflow()).steps ?? [];
  const plan = steps.find((s) => s.id === "plan");
  assert(plan, "the job must plan the tag before creating it");
  // The whole version comes from what the merge changed since the newest
  // release (docs/audits/release-contract.txt and container/), read straight
  // from the full-history checkout — the hand-edited `.release-floor` of
  // Issue #808 is gone, and nothing may stand in for it.
  assert(
    plan.run?.includes('next-release-tag.sh . "${GITHUB_SHA}"'),
    "the plan step must classify the checkout at the merge commit",
  );
  assert(
    !plan.run?.includes(".release-floor"),
    "no hand-edited release floor may decide the version",
  );
});

Deno.test("release-tag.yml - a created release points at the release notes", async () => {
  const publish = publishStep(tagJob(await loadWorkflow()).steps ?? []);
  const run = publish.run ?? "";
  // Issue #808: the notes are where a breaking release states the removed
  // configuration keys and the migration; a release body naming only the
  // tool-version asset leaves an operator nothing to read before upgrading.
  assert(
    run.includes("docs/RELEASE-NOTES.md"),
    "the release body must link the release notes",
  );
});

/** The step that mints the tool-version manifest (Issue #688). */
function mintStep(steps: Step[]): Step {
  const mint = steps.find((s) => s.run?.includes("release-manifest"));
  assert(mint, "the job must mint the release tool-version manifest");
  return mint;
}

/** The step that uploads the tool-version manifest (Issue #688). */
function publishStep(steps: Step[]): Step {
  const publish = steps.find((s) => s.run?.includes("gh release upload"));
  assert(publish, "the job must publish the release tool-version manifest");
  return publish;
}

Deno.test("release-tag.yml - the manifest is published for the commit's release tag", async () => {
  const steps = tagJob(await loadWorkflow()).steps ?? [];
  const mint = mintStep(steps);
  const publish = publishStep(steps);
  // Keyed off the tag itself, not off should_tag: a re-run after a failed
  // publish must still be able to publish for the tag already on the commit.
  assertEquals(mint.if, "steps.plan.outputs.tag != ''");
  for (const step of [mint, publish]) {
    assertEquals(step.env?.["TAG"], "${{ steps.plan.outputs.tag }}");
    assertEquals(step.env?.["ASSET"], "tool-versions.json");
    assert(
      !step.run?.includes("${{"),
      "no ${{ }} expansion may appear inside a run: body",
    );
  }
});

Deno.test("release-tag.yml - the tag is created before anything is published", async () => {
  const steps = tagJob(await loadWorkflow()).steps ?? [];
  const create = steps.findIndex((s) => s.run?.includes("git/refs"));
  const mint = steps.indexOf(mintStep(steps));
  // The tag stays the workflow's first side effect: publishing the manifest
  // must never gate, delay or roll back the tag a merge has already earned.
  assert(create < mint, "the tag must be created before the manifest");
});

Deno.test("release-tag.yml - a release already carrying the asset is left alone", async () => {
  const steps = tagJob(await loadWorkflow()).steps ?? [];
  const mintRun = mintStep(steps).run ?? "";
  const run = publishStep(steps).run ?? "";
  assert(
    mintRun.includes("gh release view") && mintRun.includes("assets"),
    "the mint must check for the asset before minting a new one",
  );
  assert(
    run.includes("gh release upload") && run.includes("gh release create"),
    "an existing release takes an upload; a missing one takes a create",
  );
  // --verify-tag: never mint a release for a tag that does not exist.
  assert(run.includes("--verify-tag"), "the release must verify the tag");
});

Deno.test("release-tag.yml - the manifest generator runs on the pinned toolchain", async () => {
  const steps = tagJob(await loadWorkflow()).steps ?? [];
  const setup = steps.find((s) => s.uses?.startsWith("denoland/setup-deno@"));
  assert(setup, "the job must install Deno to mint the manifest");
  const ref = setup.uses?.split("@")[1] ?? "";
  assert(/^[0-9a-f]{40}$/.test(ref), `setup-deno is not SHA-pinned: ${ref}`);
  assertEquals(setup.with?.["deno-version-file"], ".deno-version");
  assertEquals(setup.if, "steps.plan.outputs.tag != ''");

  const run = mintStep(steps).run ?? "";
  assert(
    run.includes("worker/deno/mod.ts release-manifest --release"),
    "the manifest must come from the tested command, not inline shell",
  );
  assert(
    run.includes("--lock=worker/deno/deno.lock") && run.includes("--frozen"),
    "the generator must run against the frozen dependency lock",
  );
});

const PUBLISH_GATE = "steps.manifest.outputs.publish == 'true'";

/**
 * Issue #5677: the invariants of the provenance chain, one message per broken
 * one. An empty list means the manifest is minted, attested, then published,
 * on job-scoped grants only.
 */
function provenanceProblems(wf: ReleaseTagWorkflow): string[] {
  const problems: string[] = [];
  const job = tagJob(wf);
  const steps = job.steps ?? [];

  const want = {
    contents: "write",
    "id-token": "write",
    attestations: "write",
  };
  if (JSON.stringify(sortKeys(job.permissions)) !== JSON.stringify(want)) {
    problems.push(
      "the tag job permissions must be exactly contents, id-token and attestations: write",
    );
  }
  const top = wf.permissions ?? {};
  if ("id-token" in top || "attestations" in top) {
    problems.push(
      "workflow-level permissions must not grant id-token or attestations",
    );
  }

  const attestIdx = steps.findIndex((s) =>
    s.uses?.startsWith("actions/attest-build-provenance@")
  );
  const mintIdx = steps.findIndex((s) => s.run?.includes("release-manifest"));
  const publishIdx = steps.findIndex((s) =>
    s.run?.includes("gh release upload")
  );
  if (
    !/^actions\/attest-build-provenance@[0-9a-f]{40}$/.test(
      steps[attestIdx]?.uses ?? "",
    )
  ) {
    problems.push(
      "there must be an actions/attest-build-provenance step pinned to a 40-character SHA",
    );
  }
  const attest = steps[attestIdx];
  const mint = steps[mintIdx];
  if (
    attest?.with?.["subject-path"] !==
      "${{ runner.temp }}/tool-versions.json" ||
    mint?.env?.["ASSET"] !== "tool-versions.json" ||
    !mint?.run?.includes('"${RUNNER_TEMP}/${ASSET}"')
  ) {
    problems.push(
      "the attested subject must be the file the mint step writes (tool-versions.json)",
    );
  }
  if (!(mintIdx >= 0 && mintIdx < attestIdx && attestIdx < publishIdx)) {
    problems.push("the steps must run in the order mint, attest, publish");
  }
  const outputs = mint?.run ?? "";
  if (
    attest?.if !== PUBLISH_GATE ||
    steps[publishIdx]?.if !== PUBLISH_GATE ||
    mint?.id !== "manifest" ||
    !outputs.includes('echo "publish=false" >> "${GITHUB_OUTPUT}"') ||
    !outputs.includes('echo "publish=true" >> "${GITHUB_OUTPUT}"')
  ) {
    problems.push(
      "attest and publish must both be gated on the mint step's publish output",
    );
  }
  if (attest?.["continue-on-error"]) {
    problems.push(
      "the attest step must not set continue-on-error: a failed attestation has to stop the publish",
    );
  }
  return problems;
}

function sortKeys(o: Record<string, string> | undefined) {
  const out: Record<string, string> = {};
  const order = ["contents", "id-token", "attestations"];
  for (
    const [k, v] of Object.entries(o ?? {}).sort(([a], [b]) => a < b ? -1 : 1)
  ) out[k] = v;
  // Compare as an ordered projection of the wanted keys plus any extras.
  const ordered: Record<string, string> = {};
  for (const k of order) if (out[k] !== undefined) ordered[k] = out[k];
  for (const k of Object.keys(out)) {
    if (!(k in ordered)) ordered[k] = out[k] as string;
  }
  return ordered;
}

Deno.test("release-tag.yml - the manifest is attested before it is published", async () => {
  assertEquals(provenanceProblems(await loadWorkflow()), []);
});

async function mutated(
  mutate: (wf: ReleaseTagWorkflow, steps: Step[]) => void,
): Promise<string[]> {
  const wf = structuredClone(await loadWorkflow());
  mutate(wf, tagJob(wf).steps ?? []);
  return provenanceProblems(wf);
}

const attestOf = (steps: Step[]) =>
  steps.find((s) => s.uses?.startsWith("actions/attest-build-provenance@"))!;
const publishOf = (steps: Step[]) => publishStep(steps);

Deno.test("release-tag.yml - provenance: dropping id-token from the job is caught", async () => {
  const problems = await mutated((wf) => {
    delete tagJob(wf).permissions!["id-token"];
  });
  assertEquals(problems.length, 1);
  assert(
    problems[0]?.includes("exactly contents, id-token and attestations") ===
      true,
  );
});

Deno.test("release-tag.yml - provenance: continue-on-error on the attest step is caught", async () => {
  const problems = await mutated((_wf, steps) => {
    attestOf(steps)["continue-on-error"] = true;
  });
  assertEquals(problems.length, 1);
  assert(problems[0]?.includes("continue-on-error") === true);
});

Deno.test("release-tag.yml - provenance: id-token at workflow level is caught", async () => {
  const problems = await mutated((wf) => {
    wf.permissions!["id-token"] = "write";
  });
  assertEquals(problems.length, 1);
  assert(problems[0]?.includes("workflow-level permissions") === true);
});

Deno.test("release-tag.yml - provenance: an attest action on a floating tag is caught", async () => {
  const problems = await mutated((_wf, steps) => {
    attestOf(steps).uses = "actions/attest-build-provenance@v4";
  });
  assertEquals(problems.length, 1);
  assert(problems[0]?.includes("40-character SHA") === true);
});

Deno.test("release-tag.yml - provenance: attesting after the publish is caught", async () => {
  const problems = await mutated((_wf, steps) => {
    const attest = attestOf(steps);
    steps.splice(steps.indexOf(attest), 1);
    steps.splice(steps.indexOf(publishOf(steps)) + 1, 0, attest);
  });
  assertEquals(problems.length, 1);
  assert(problems[0]?.includes("order mint, attest, publish") === true);
});

Deno.test("release-tag.yml - provenance: a publish gated on the plan alone is caught", async () => {
  const problems = await mutated((_wf, steps) => {
    publishOf(steps).if = "steps.plan.outputs.tag != ''";
  });
  assertEquals(problems.length, 1);
  assert(
    problems[0]?.includes("gated on the mint step's publish output") === true,
  );
});

Deno.test("release-tag.yml - provenance: attesting a different file is caught", async () => {
  const problems = await mutated((_wf, steps) => {
    attestOf(steps).with!["subject-path"] = "${{ runner.temp }}/other.json";
  });
  assertEquals(problems.length, 1);
  assert(problems[0]?.includes("attested subject") === true);
});

/** Run a git command in `cwd`, returning its trimmed stdout. */
async function git(args: string[], cwd: string): Promise<string> {
  const out = await new Deno.Command("git", {
    args: [...NO_HOST_HOOKS_ARGS, ...args],
    cwd,
    stdout: "piped",
    stderr: "piped",
    env: {
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...NO_HOST_GIT_CONFIG,
    },
  }).output();
  assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout).trim();
}

Deno.test("release-tag - the plan step reads real git tag output", async () => {
  const dir = await Deno.makeTempDir({ prefix: "release_tag_plan_" });
  try {
    await git(["init", "-q", "-b", "main"], dir);
    await git(["config", "commit.gpgsign", "false"], dir);
    await git(["config", "user.email", "test@example.com"], dir);
    await git(["config", "user.name", "test"], dir);
    await Deno.mkdir(`${dir}/docs/audits`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/docs/audits/release-contract.txt`,
      "# generated\nconfig repos\n",
    );
    await Deno.writeTextFile(`${dir}/file.txt`, "one\n");
    await git(["add", "-A"], dir);
    await git(["commit", "-qm", "first"], dir);
    await git(["tag", "1.0.9"], dir);
    await Deno.writeTextFile(`${dir}/file.txt`, "two\n");
    await git(["commit", "-qam", "second"], dir);
    const head = await git(["rev-parse", "HEAD"], dir);

    // Exactly what the workflow step runs: the checkout and the merge commit.
    const script = `${repoRoot()}.github/scripts/next-release-tag.sh`;
    const runPlan = async () => {
      const out = await new Deno.Command("bash", {
        args: [script, ".", head],
        cwd: dir,
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
      return new TextDecoder().decode(out.stdout);
    };

    assertEquals(await runPlan(), "should_tag=true\ntag=1.0.10\nbump=patch\n");

    // Re-running after the tag exists is a no-op, not a second tag.
    await git(["tag", "1.0.10", head], dir);
    assertEquals(
      await runPlan(),
      "should_tag=false\ntag=1.0.10\nbump=none\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
