/**
 * The run-mode setting — container, and only container (Issue #4, parent
 * #4145, milestone #4060).
 *
 * Containment is mandatory: the worker runs inside the Vibe Coder container.
 * The former `native` mode (a host-native run, Issue #4148) and the macOS
 * `seatbelt` mode (native under a `sandbox-exec` profile, Issue #4300) were
 * removed by Issue #4 — a host-mode run sits outside the #4060 boundary this
 * project's risk profile is written against, and the fleet ran the two
 * host-mode branches only long enough to prove the container one.
 *
 * The resolution lives in the Rust program, `vibecoder run-mode`
 * (`container/vibecoder/src/run_mode.rs`, Issue #6367): `VIBE_RUN_MODE`, then
 * the `.config.json` `run_mode` key, then `container`, and a value naming a
 * removed mode or no mode at all fails **loud** in that one place rather than
 * being silently coerced to a container run the operator did not know they
 * were getting (Issue #3234). The launchers start the program directly;
 * TypeScript that needs the mode asks the same program through
 * {@link resolveRunMode}. This module keeps the spelling of the setting, which
 * the configuration validator and the CI coverage check read.
 *
 * ```mermaid
 * flowchart LR
 *     E["VIBE_RUN_MODE"] -->|wins| R["vibecoder run-mode"]
 *     C[".config.json<br/>run_mode"] --> R
 *     D["default: container"] --> R
 *     R --> M{"container"}
 *     M -->|native / seatbelt| X["refused — removed (Issue #4)"]
 *     M -->|anything else| Y["refused — not a run mode"]
 * ```
 *
 * Australian English spelling throughout (behaviour, organisation).
 */

import type { EnvLookup } from "./env_lookup.ts";
import { askHostProgram, refusal } from "./host_program.ts";

/** Where the worker runs: inside the container. The only member. */
export type RunMode = "container";

/** Every run mode the worker supports. */
export const RUN_MODES: readonly RunMode[] = ["container"];

/** The default — and only — run mode. */
export const DEFAULT_RUN_MODE: RunMode = "container";

/**
 * Run modes that once existed and were removed (Issue #4). Named so a
 * configuration still carrying one gets the removal explained, not a generic
 * "not a run mode".
 */
export const REMOVED_RUN_MODES: readonly string[] = ["native", "seatbelt"];

/** `.config.json` key that selects the run mode. */
export const RUN_MODE_CONFIG_KEY = "run_mode";

/** Environment variable that overrides the configuration for one run. */
export const RUN_MODE_ENV = "VIBE_RUN_MODE";

/** Type guard: is `value` a run mode the worker supports? */
export function isRunMode(value: unknown): value is RunMode {
  return typeof value === "string" &&
    (RUN_MODES as readonly string[]).includes(value);
}

/** What {@link resolveRunMode} needs. */
export interface ResolveRunModeOptions {
  /**
   * The configuration file to read `run_mode` from. Omitted, the program
   * reads the file `CONFIG_PATH` names, else `.config.json` in {@link cwd}.
   */
  configFile?: string;
  /**
   * The environment the program sees. Omitted, it inherits this process's.
   * Given, only `VIBE_RUN_MODE` and `CONFIG_PATH` are passed, from this lookup.
   */
  env?: EnvLookup;
  /** The directory a relative configuration file is found in. */
  cwd?: string;
  /** The program to start. Tests name one; omitted, it is looked up. */
  binary?: string;
}

/** What is asked, for every call. */
const QUESTION = {
  subcommand: "run-mode",
  subject: "the run mode",
  envNames: [RUN_MODE_ENV, "CONFIG_PATH"],
} as const;

/**
 * Ask the Rust program for the run mode.
 *
 * @throws With the program's own message when it refuses (a removed or
 *   unrecognised mode, a broken configuration file), and naming `run-mode`
 *   when the program cannot be started or does not answer
 */
export async function resolveRunMode(
  options: ResolveRunModeOptions = {},
): Promise<RunMode> {
  const answer = await askHostProgram({
    ...QUESTION,
    args: options.configFile !== undefined
      ? ["--config", options.configFile]
      : [],
    env: options.env,
    cwd: options.cwd,
    binary: options.binary,
  });
  const refused = refusal(answer, QUESTION);
  if (refused) throw refused;
  const mode = answer.output.stdout.trim();
  if (!isRunMode(mode)) {
    throw new Error(
      `${answer.binary} run-mode printed ${
        JSON.stringify(mode)
      }, not a run mode`,
    );
  }
  return mode;
}
