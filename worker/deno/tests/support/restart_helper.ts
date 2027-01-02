/**
 * A recording `container-restart-helper` for tests of the host program's
 * `record` step (Issue #6675).
 *
 * The program starts the helper as its own process, so a test cannot hand it
 * a function. It hands it this script instead: every request is recorded, and
 * a step answers with what the test queued, or as the real helper would.
 */

import {
  filePathOf,
  RESTART_HELPER_TIMEOUT_SECONDS,
  type RestartHelper,
} from "../../lib/container_restart_backoff.ts";
import type { HostFailurePayload } from "../../lib/host_failure_hook.ts";

/** One request the program made. */
export interface HelperCall {
  step: string;
  request: Record<string, unknown>;
}

/** The helper to pass, and what it was asked. */
export interface FakeRestartHelper {
  helper: RestartHelper;
  /** Queue answers for `step`, first first; `{ exit: n }` exits with `n`. */
  queue: (step: string, answers: unknown[]) => Promise<void>;
  /** Every request so far, or those of one step. */
  calls: (step?: string) => Promise<HelperCall[]>;
}

/** A fake helper keeping its records in `dir`, which must exist. */
export function fakeRestartHelper(dir: string): FakeRestartHelper {
  return {
    helper: {
      deno: Deno.execPath(),
      lock: filePathOf(new URL("../../deno.lock", import.meta.url)),
      entry: filePathOf(
        new URL("./restart_helper_fake_main.ts", import.meta.url),
      ),
      args: [dir],
      timeoutSeconds: RESTART_HELPER_TIMEOUT_SECONDS,
    },
    queue: async (step, answers) => {
      await Deno.writeTextFile(`${dir}/${step}.json`, JSON.stringify(answers));
    },
    calls: async (step) => {
      let text = "";
      try {
        text = await Deno.readTextFile(`${dir}/calls.jsonl`);
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      return text.split("\n").filter((line) => line !== "")
        .map((line) => JSON.parse(line) as HelperCall)
        .filter((call) => step === undefined || call.step === step);
    },
  };
}

/** A real `callbacks.host_failure` hook that records what it was given. */
export interface RecordingHook {
  /** The hook, as `readHostFailureHook` reads one. */
  config: { kind: "hook"; path: string; timeoutSeconds: number };
  /** The exit status the hook answers with from now on (0 is `ok`). */
  exitWith: (status: number) => Promise<void>;
  /** The context documents it was started with, oldest first. */
  documents: () => Promise<HostFailurePayload[]>;
}

/** Shell-quote a path for the hook body. */
function quoted(path: string): string {
  return `'${path.replaceAll("'", `'\\''`)}'`;
}

/** A recording hook kept in `dir`, which must exist. */
export async function recordingHook(dir: string): Promise<RecordingHook> {
  const path = `${dir}/host-failure.sh`;
  const log = `${dir}/hook-documents.jsonl`;
  const status = `${dir}/hook-status`;
  await Deno.writeTextFile(status, "0");
  await Deno.writeTextFile(
    path,
    [
      "#!/bin/sh",
      `{ tr -d "\\n" < "$VIBECODER_CALLBACK_CONTEXT"; echo; } >> ${
        quoted(log)
      }`,
      `exit "$(cat ${quoted(status)})"`,
    ].join("\n") + "\n",
  );
  await Deno.chmod(path, 0o755);
  return {
    config: { kind: "hook", path, timeoutSeconds: 10 },
    exitWith: (code) => Deno.writeTextFile(status, String(code)),
    documents: async () => {
      const text = await Deno.readTextFile(log).catch(() => "");
      return text.split("\n").filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as HostFailurePayload);
    },
  };
}
