/**
 * The one way TypeScript asks the host program for a step of the container
 * restart backoff (Issue #6580, part of #6371).
 *
 * The decision and state half of the launcher outcome recorder is the host
 * program's (`vibecoder container-restart-backoff <step> --request <json>`,
 * container/vibecoder/src/container_restart_backoff.rs): the outcome
 * classification, the backoff, the streak and its escalation plan, the state
 * file, the markers the run and the launcher leave behind, and each
 * outcome's self-heal events (Issue #6589), and the escalation's books: its
 * report, the in-flight issue and each attempt's settlement (Issue #6590).
 * The channels in lib/container_restart_backoff.ts, and the marker readers in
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
 * @throws When no program can be started, or it refuses the request; the
 *   error names `container-restart-backoff` and the step either way
 */
export async function askRestartProgram(
  step: string,
  request: Record<string, unknown>,
  warn: (message: string) => void = (message) => console.error(message),
  options: { timeoutMs?: number } = {},
): Promise<unknown> {
  const question = {
    subcommand: RESTART_PROGRAM_SUBCOMMAND,
    // On stdin (Issue #6675): the record carries the crash configuration's
    // webhook URL, which other local users must not read in argv.
    args: [step, "--request", "-"],
    stdin: requestJson(request),
    subject: `the container restart ${step}`,
    envNames: [],
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  };
  const answer = await askHostProgram(question);
  const refused = refusal(answer, question);
  if (refused) {
    // A program that started and refused answers with its own stderr alone:
    // name the command and step, so the recorder's failure says whose it is.
    if (refused.message.includes(RESTART_PROGRAM_SUBCOMMAND)) throw refused;
    throw new Error(
      `${RESTART_PROGRAM_SUBCOMMAND} ${step}: ${refused.message}`,
      { cause: refused },
    );
  }
  for (const line of answer.output.stderr.split("\n")) {
    if (line.trim() !== "") warn(line);
  }
  return JSON.parse(answer.output.stdout);
}
