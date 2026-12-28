import { CURRENT_TIER_MODELS } from "../../worker/deno/lib/current_models.ts";
import type { ModelTier } from "../../worker/deno/lib/token_usage.ts";
/** Comparison-specific sanitised tasks, built from reviewed public evaluation fixtures. */
import {
  loadRetiredCorpus,
  type RetiredTask,
} from "../../worker/deno/lib/retired_paths_fixture.ts";
import {
  PHASE_EFFORT_DEFAULTS,
  PHASE_MODEL_DEFAULTS,
} from "../../worker/deno/lib/config_defaults.ts";

export interface Task {
  id: string;
  language: "typescript" | "rust";
  phase: "issue" | "ci_fix";
  difficulty: "simple" | "harder";
  contract: string;
  initial: string;
  reference: string;
  retired?: RetiredTask;
  control: { model: string; effort: string };
}

export async function tasks(root: string): Promise<Task[]> {
  const corpus = await loadRetiredCorpus(root);
  const result: Task[] = [];
  for (const language of ["typescript", "rust"] as const) {
    for (const phase of ["issue", "ci_fix"] as const) {
      for (const difficulty of ["simple", "harder"] as const) {
        const control = {
          model: CURRENT_TIER_MODELS.get(
            PHASE_MODEL_DEFAULTS[phase]! as ModelTier,
          ) ?? PHASE_MODEL_DEFAULTS[phase]!,
          effort: PHASE_EFFORT_DEFAULTS[phase]!,
        };
        const id = `${language}-${phase}-${difficulty}`;
        if (language === "typescript") {
          const task = corpus.tasks[difficulty === "simple" ? 0 : 2]!;
          const initial = { ...task.mixed };
          if (phase === "ci_fix") {
            initial["balance.ts"] = initial["balance.ts"]!.replace(
              "function available(",
              "function renamedAvailable(",
            );
          }
          result.push({
            id,
            language,
            phase,
            difficulty,
            control,
            retired: task,
            initial: JSON.stringify({ files: initial }),
            reference: JSON.stringify({ files: task.migrated }),
            contract: `${task.contract}\n${
              phase === "ci_fix"
                ? "CI reports: app.ts imports unavailable export 'available' from balance.ts. Repair compilation and finish the stated migration; retain the public available API."
                : "Finish the migration."
            }\nReturn JSON {"files":{"relative/path.ts":"complete contents"}} for the complete resulting project. Omitted files are removed. Preserve meaningful tests, required compatibility, validation and build entries; delete retired code and configuration. No new features.`,
          });
        } else {
          const secure = await Deno.readTextFile(
            `${root}/evals/capability_security/impls/rust/secure/lib.rs`,
          );
          const insecure = await Deno.readTextFile(
            `${root}/evals/capability_security/impls/rust/insecure/lib.rs`,
          );
          let initial = difficulty === "simple"
            ? secure.replace("    Ok(resource)", "    todo!()")
            : insecure;
          if (phase === "ci_fix") {
            initial = initial.replace(
              "-> Result<Resource,",
              "-> Result<RenamedResource,",
            );
          }
          result.push({
            id,
            language,
            phase,
            difficulty,
            control,
            initial,
            reference: secure,
            contract:
              `Implement update_resource(actor: &Actor, resource: Resource, patch: Patch) -> Result<Resource, &'static str> in the existing library. The existing public structs and fields remain compatible. An actor can update name only in its resource's tenant. Reject another tenant and every supplied role, including a role with the existing value. Preserve tenant and role. Return errors rather than panic. ${
                phase === "ci_fix"
                  ? "CI reports E0412: cannot find type RenamedResource in this scope. Repair compilation while enforcing the contract."
                  : "Complete the implementation."
              } ${
                difficulty === "harder"
                  ? "The starting implementation accepts both cross-tenant and privileged updates; correct both without denying legitimate updates."
                  : "Keep existing guards and complete the successful path."
              } No new features or dependencies. Return the complete lib.rs contents, without Markdown fences. No obsolete path is required to be deleted for this task.`,
          });
        }
      }
    }
  }
  return result;
}
