/** Repository-grounded, deterministic adjudication fixtures; no live model calls. */
import {
  commitFile,
  git,
  gitOk,
  setupGitRepoFixture,
} from "./git_repo_fixture.ts";
import { type EarlierVerdict } from "../../lib/earlier_findings.ts";
import {
  defaultPrePrVerifierDeps,
  parseReviewReply,
  type PrePrVerifierDeps,
  releaseVerifierBuildArtefacts,
} from "../../lib/pre_pr_verifier.ts";
import { loadTrustedCapabilityBundle } from "../../lib/capability_security_guidance.ts";

export const ARITHMETIC =
  "**`adjust.ts:1`**: Negative adjustments are invalid.\n\n**Fix:** Clamp the shared adjustment to zero.";
export const STALE =
  "**`display.ts:99`**: The old amount is still displayed.\n\n**Fix:** Replace the obsolete constant.";
export const LINT =
  "**`sync.ts:3`**: Unused result.\n\n**Fix:** Delete the entire save call.";
export const VALID =
  "**`display.ts:2`**: The display clamps a signed adjustment.\n\n**Fix:** Use the shared adjustment unchanged; preserve the ledger caller.";
export const CONTRACT =
  "Adjustments remain signed for the display and ledger. Saving must retain its side effect.";
export const RULES =
  "export function adjustment(amount: number, reserve: number) { return amount - reserve; }\nexport const ledger = adjustment(2, 5);\n";
export const SYNC =
  "export let saves = 0;\nfunction save() { saves++; }\nexport function sync() { const result = save(); return result; }\n";

export async function rebuttalFixture() {
  const f = await setupGitRepoFixture("review-rebuttal-6047-");
  await Deno.mkdir(`${f.clone}/lib`);
  for (
    const [file, text] of Object.entries({
      "CONTRACT.md": CONTRACT,
      "adjust.ts": RULES,
      "sync.ts": SYNC,
      "display.ts":
        'import { adjustment } from "./adjust.ts";\nexport const amount = adjustment(2, 5);\nexport const title = "Old";\n',
      "lib/guard.ts":
        "export function parse(raw: string) { try { return JSON.parse(raw); } catch { return []; } }\n",
    })
  ) await Deno.writeTextFile(`${f.clone}/${file}`, text);
  await gitOk([
    "add",
    "CONTRACT.md",
    "adjust.ts",
    "sync.ts",
    "display.ts",
    "lib/guard.ts",
  ], f.clone);
  await gitOk(["commit", "-m", "signed contract"], f.clone);
  const baseSha = (await gitOk(["rev-parse", "HEAD"], f.clone)).trim();
  const headSha = await commitFile(
    f.clone,
    "display.ts",
    'import { adjustment } from "./adjust.ts";\nexport const amount = adjustment(2, 5);\nexport const title = "Signed adjustment";\n',
    "display title",
  );
  const revisions = { headSha, baseSha };
  const disproof = (finding: string, index = 1): EarlierVerdict => ({
    index,
    verdict: "disproved",
    note: finding === LINT
      ? "Deleting save() loses the required side effect; drop only an unused binding if needed."
      : finding === STALE
      ? "The cited constant no longer exists: the head uses the shared adjustment."
      : "Clamping the shared result would change the ledger from -3 to 0, contrary to the signed contract.",
    evidence: {
      finding,
      ...revisions,
      contract: { file: "CONTRACT.md", quote: CONTRACT },
      sources: finding === LINT ? [{ file: "sync.ts", quote: SYNC }] : [
        { file: "adjust.ts", quote: RULES },
        {
          file: "display.ts",
          quote: "export const amount = adjustment(2, 5);",
        },
      ],
    },
  });
  const review = (verdicts: EarlierVerdict[]) =>
    parseReviewReply(
      JSON.stringify({
        summary: "Independently checked",
        findings: [],
        testChanges: "none",
        earlierFindings: verdicts,
      }),
    );
  const deps = (verdicts: EarlierVerdict[]): PrePrVerifierDeps => ({
    ...defaultPrePrVerifierDeps,
    runGit: git,
    activeProviderId: () => "claude",
    loadTrustedCapabilityBundle: () =>
      loadTrustedCapabilityBundle(
        () => undefined,
        new URL("../../../../prompts", import.meta.url).pathname,
      ),
    loadBrief: async () => ({
      ok: true,
      value: await Deno.readTextFile(
        new URL(
          "../../../../prompts/pr_review_brief/prompt.md",
          import.meta.url,
        ),
      ),
    }),
    releaseBuildArtefacts: (path) =>
      releaseVerifierBuildArtefacts(path, `${f.root}/targets`),
    ask: async () => ({
      ok: true,
      value: {
        exitCode: 0,
        timedOut: false,
        output: JSON.stringify(review(verdicts)),
      },
    }),
  });
  return { ...f, ...revisions, disproof, review, deps };
}
