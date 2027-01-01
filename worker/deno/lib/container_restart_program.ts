/**
 * The one way TypeScript asks the host program for a step of the container
 * restart backoff (Issue #6580, part of #6371).
 *
 * The decision and state half of the launcher outcome recorder is the host
 * program's (`vibecoder container-restart-backoff <step> --request <json>`,
 * container/vibecoder/src/container_restart_backoff.rs): the outcome
 * classification, the backoff, the streak and its escalation plan, the state
 * file, and the markers the run and the launcher leave behind. The escalation
 * half in lib/container_restart_backoff.ts, and the marker readers in
 * lib/quota_pause.ts and lib/launcher_termination.ts, ask it here. There is no
 * TypeScript copy of a rule to fall back to.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { askHostProgram, refusal } from "./host_program.ts";

/**
 * The host program's subcommand for the decision and state half. Every rule
 * below is the program's: this module asks it one step at a time, and no
 * TypeScript copy of a rule remains to fall back to.
 */
const RESTART_PROGRAM_SUBCOMMAND = "container-restart-backoff";

/**
 * A request as JSON. A number JSON cannot carry (`NaN`, `Infinity`) goes as
 * its `String()`, which the program reads with `Number()`'s rules, so an
 * override the caller got wrong is refused there as it was here.
 */
function requestJson(request: Record<string, unknown>): string {
  return JSON.stringify(
    request,
    (_key, value) =>
      typeof value === "number" && !Number.isFinite(value)
        ? String(value)
        : value,
  );
}

/**
 * Ask the program one step, passing what it found unusable on disk to
 * `warn`, one line each.
 *
 * @throws When no program can be started, or it refuses the request
 */
export async function askRestartProgram(
  step: string,
  request: Record<string, unknown>,
  warn: (message: string) => void = (message) => console.error(message),
): Promise<unknown> {
  const question = {
    subcommand: RESTART_PROGRAM_SUBCOMMAND,
    args: [step, "--request", requestJson(request)],
    subject: `the container restart ${step}`,
    envNames: [],
  };
  const answer = await askHostProgram(question);
  const refused = refusal(answer, question);
  if (refused) throw refused;
  for (const line of answer.output.stderr.split("\n")) {
    if (line.trim() !== "") warn(line);
  }
  return JSON.parse(answer.output.stdout);
}
