/** Share review records without mounting other rounds or provider homes. */
import { readCredentialInput } from "./provider_credential_stage.ts";
import { redactSecrets } from "./secret_redaction.ts";

const RECORD_FILES = ["log.jsonl", "guidance.jsonl", "summary.md", "open.json"];
const HISTORY_CAP = 64 * 1024 * 1024;
const MANIFEST = ".review-state.json";

interface ReviewStateTransport {
  shared: string;
  round: string;
  baselines: Record<string, number>;
}

/** Stage named non-secret records into one round, retaining host-only cursors. */
export async function stageReviewLaunchState(
  launchDir: string,
  shared: string,
  round: string,
): Promise<void> {
  const baselines: Record<string, number> = {};
  await Deno.mkdir(`${round}/shared-state`, { recursive: true });
  for (const file of RECORD_FILES) {
    const source = await readCredentialInput(`${shared}/${file}`, HISTORY_CAP);
    if (source === null && !file.endsWith(".jsonl")) continue;
    const text = redactSecrets(source ?? "");
    await Deno.writeTextFile(`${round}/shared-state/${file}`, text);
    if (file.endsWith(".jsonl")) baselines[file] = text.split("\n").filter(line => line.trim()).length;
  }
  const manifest: ReviewStateTransport = { shared, round, baselines };
  await Deno.writeTextFile(`${launchDir}/${MANIFEST}`, JSON.stringify(manifest), { mode: 0o600 });
}

/** Collect appended records through host redaction; retries do not duplicate them. */
export async function collectReviewLaunchState(launchDir: string): Promise<void> {
  const saved = await readCredentialInput(`${launchDir}/${MANIFEST}`);
  if (saved === null) return;
  const manifest = JSON.parse(saved) as ReviewStateTransport;
  for (const [file, baseline] of Object.entries(manifest.baselines)) {
    if (!RECORD_FILES.includes(file) || !file.endsWith(".jsonl") || !Number.isSafeInteger(baseline) || baseline < 0) {
      throw new Error("Refusing malformed review state transport; round retained");
    }
    const text = await readCredentialInput(`${manifest.round}/shared-state/${file}`, HISTORY_CAP);
    if (text === null) throw new Error("Review state transport disappeared; round retained");
    const lines = text.split("\n").filter(line => line.trim());
    if (lines.length < baseline) throw new Error("Review state transport was truncated; round retained");
    const target = `${manifest.shared}/${file}`;
    const existing = new Set((await readCredentialInput(target, HISTORY_CAP) ?? "").split("\n"));
    const appended: string[] = [];
    for (const line of lines.slice(baseline)) {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Review record must be a JSON object; round retained");
      const safe = redactSecrets(JSON.stringify(parsed));
      if (!existing.has(safe)) {
        appended.push(safe);
        existing.add(safe);
      }
    }
    if (appended.length > 0) {
      await Deno.mkdir(manifest.shared, { recursive: true });
      await Deno.writeTextFile(target, appended.join("\n") + "\n", { append: true });
    }
  }
}
