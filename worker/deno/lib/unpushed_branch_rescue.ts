/** Transport for the Rust rescue; ownership, protected-branch policy and audited git have shared owners. */
import { checkCloneOwnership } from "./broken_clone.ts";
import { isProtectedBranch } from "./git_branch.ts";
import { runGitCommand } from "./git_timeout.ts";
import {
  encodeVibecoderField as field,
  runVibecoder,
} from "./vibecoder_binary.ts";

/** Outcome of the push-before-delete rescue (Issue #4170). */
export interface UnpushedRescueResult {
  /** True when the directory is safe to delete (nothing unpushed remains). */
  ok: boolean;
  /** Branches that were pushed by the rescue. */
  pushedBranches: string[];
  /** Failure detail when `ok` is false. */
  detail: string;
  /** Ownership could not be trusted; do not run git in this clone. */
  untrusted?: boolean;
}

/** Push unpushed branches through the audited git runner, preserving the injected seams. */
export async function pushUnpushedBranches(repoDir: string, deps: {
  checkOwnership?: typeof checkCloneOwnership;
  runGit?: typeof runGitCommand;
} = {}): Promise<UnpushedRescueResult> {
  const refusal = await (deps.checkOwnership ?? checkCloneOwnership)(
    repoDir,
    undefined,
    undefined,
    true,
    true,
  );
  let body = `ownership\t${field(refusal ?? "")}\n`;
  // A failed call keeps this directory only; callers rely on no throw.
  try {
    // Each Rust reply asks for one effect, or ends the finite git branch traversal.
    while (true) {
      const reply: { kind: "git"; args: string[] } | {
        kind: "protected";
        branch: string;
      } | { kind: "done"; result: UnpushedRescueResult } = JSON.parse(
        await runVibecoder(
          ["unpushed-branch-rescue", repoDir],
          30_000,
          undefined,
          body,
        ),
      );
      switch (reply.kind) {
        case "done":
          return reply.result;
        case "protected":
          body += `protected\t${isProtectedBranch(reply.branch) ? "1" : "0"}\n`;
          break;
        case "git": {
          const response = await (deps.runGit ?? runGitCommand)(reply.args);
          const output = response.ok
            ? response.value
            : { code: -1, stdout: "", stderr: response.error.message };
          body += [
            "git",
            String(output.code),
            field(output.stdout),
            field(output.stderr),
          ].join("\t") + "\n";
          break;
        }
        default:
          throw new Error("unpushed-branch-rescue: malformed Rust reply");
      }
    }
  } catch (error) {
    return {
      ok: false,
      pushedBranches: [],
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
