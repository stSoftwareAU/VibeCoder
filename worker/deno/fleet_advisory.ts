/** Standalone entry point vendored into each repository; no central runtime imports. */
import { runFleetAdvisory } from "./lib/fleet_advisory.ts";
import { defaultOsvScanDeps } from "./lib/osv_advisory_scan.ts";
import { runGh } from "./lib/advisory_track.ts";
import { readCargoResolvedExposure } from "./lib/cargo_resolved_exposure.ts";
import { fetchCrateIndex } from "./lib/crates_sparse_index.ts";
import { runGitCommand } from "./lib/git_timeout.ts";

const readTextFile = (path: string) => Deno.readTextFile(path);
const osv = defaultOsvScanDeps();
const trusted = ["schedule", "workflow_dispatch"].includes(
  Deno.env.get("GITHUB_EVENT_NAME") ?? "",
) &&
  Deno.env.get("GITHUB_REF_NAME") === Deno.env.get("ADVISORY_DEFAULT_BRANCH") &&
  !!Deno.env.get("ADVISORY_DEFAULT_BRANCH");
const result = await runFleetAdvisory(Deno.args, {
  readTextFile,
  listFiles: async (root) => {
    const result = await runGitCommand(["ls-files", "-z"], {
      cwd: root,
      timeoutSeconds: 20,
    });
    if (!result.ok) throw result.error;
    if (result.value.code !== 0) {
      throw new Error(
        result.value.stderr || `git ls-files exited ${result.value.code}`,
      );
    }
    return result.value.stdout.split("\0").filter((path) => path !== "");
  },
  qualify: {
    readTextFile,
    appendTextFile: (path, text) =>
      Deno.writeTextFile(path, text, { append: true }),
    osv,
    fetchCrateIndex,
    cargoExposure: readCargoResolvedExposure,
  },
  track: trusted
    ? {
      readTextFile,
      osv,
      gh: runGh,
      now: osv.now,
      cargoExposure: readCargoResolvedExposure,
    }
    : null,
});
console.log(result.message);
if (!result.success) Deno.exit(1);
