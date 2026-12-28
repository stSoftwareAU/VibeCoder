/**
 * container-apt-pins command (Issue #6279).
 *
 * Checks that every exact apt pin in a Containerfile still resolves against
 * the Debian mirror of the image it installs into, by a dry-run
 * `apt-get install -s` inside that image. With `--notify`, a run that finds a
 * vanished pin files one refresh issue, or leaves the open one it filed
 * before; the scheduled `.github/workflows/container-apt-pins.yml` job uses
 * this so the pin is refreshed before a feature PR's `container-build` meets
 * it.
 *
 * Usage (from the repository root):
 *   deno run --allow-read --allow-run worker/deno/mod.ts container-apt-pins \
 *     [--containerfile container/Containerfile] [--runtime docker|podman] \
 *     [--notify --repo owner/repo --run-url <url>]
 *
 * Without `--runtime` the dry run uses this machine's own apt, which is right
 * only inside the image itself. The command fails (exit 1) when a pin is
 * missing, the package lists could not be fetched, or apt failed otherwise:
 * a run that checked nothing is never green.
 *
 * Config-optional: needs only a container runtime or apt, and `gh` for
 * `--notify`.
 *
 * Australian English spelling throughout (behaviour, recognise).
 */

import type { Command, CommandResult } from "../types.ts";
import {
  APT_PIN_REFRESH_ISSUE_TITLE,
  type AptPinOutcome,
  type AptScriptRunner,
  buildAptPinRefreshIssue,
  checkAptPins,
  containerAptRunner,
  describePin,
  localAptRunner,
  parseContainerAptPins,
} from "../lib/container_apt_pins.ts";
import { runGhCommand } from "../lib/github.ts";
import { findFleetAuthoredIssuesTitled } from "../lib/idle_task_wrapper_dedup.ts";
import { DEFAULT_TRUSTED_AUTHORS } from "../lib/advisory_track.ts";

export const DEFAULT_CONTAINERFILE = "container/Containerfile";

/** Injectable I/O, for tests. */
export interface ContainerAptPinsDeps {
  readTextFile: (path: string) => Promise<string>;
  runnerFor: (runtime: string | undefined) => AptScriptRunner;
  gh: (args: string[]) => Promise<string>;
  log: (message: string) => void;
}

const defaultDeps: ContainerAptPinsDeps = {
  readTextFile: (path) => Deno.readTextFile(path),
  runnerFor: (runtime) =>
    runtime === undefined ? localAptRunner : containerAptRunner(runtime),
  gh: runGhCommand,
  log: (message) => console.error(message),
};

function stringArg(args: Record<string, unknown>, key: string) {
  const v = args[key];
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
}

/**
 * File the refresh issue unless an open one the Actions bot filed exists.
 * Returns a line for the command's message; throws when `gh` fails.
 */
async function notify(
  repo: string,
  containerfile: string,
  outcome: Extract<AptPinOutcome, { kind: "missing" }>,
  runUrl: string | undefined,
  deps: ContainerAptPinsDeps,
): Promise<string> {
  const existing = await findFleetAuthoredIssuesTitled({
    repo,
    title: APT_PIN_REFRESH_ISSUE_TITLE,
    ghCommand: deps.gh,
    context: "container-apt-pins",
    fleetAuthors: DEFAULT_TRUSTED_AUTHORS,
    log: deps.log,
  });
  if (existing.length > 0) {
    return `refresh issue #${existing[0]?.number} is already open`;
  }
  const issue = buildAptPinRefreshIssue(outcome.missing, containerfile, runUrl);
  const url = (await deps.gh([
    "issue",
    "create",
    "--repo",
    repo,
    "--title",
    issue.title,
    "--body",
    issue.body,
  ])).trim();
  return `filed refresh issue ${url}`;
}

/** The command's work, with injectable I/O. */
export async function runContainerAptPins(
  args: Record<string, unknown>,
  deps: ContainerAptPinsDeps = defaultDeps,
): Promise<CommandResult<AptPinOutcome>> {
  const containerfile = stringArg(args, "containerfile") ??
    DEFAULT_CONTAINERFILE;
  const runtime = stringArg(args, "runtime");
  if (runtime !== undefined && runtime !== "docker" && runtime !== "podman") {
    return {
      success: false,
      message: `container-apt-pins: --runtime must be docker or podman`,
    };
  }
  const wantNotify = args["notify"] === true || args["notify"] === "true";
  const repo = stringArg(args, "repo");
  if (wantNotify && repo === undefined) {
    return {
      success: false,
      message: "container-apt-pins: --notify needs --repo owner/repo",
    };
  }

  let text: string;
  try {
    text = await deps.readTextFile(containerfile);
  } catch (error) {
    return {
      success: false,
      message: `container-apt-pins: cannot read ${containerfile}: ${error}`,
    };
  }
  const parsed = parseContainerAptPins(text);
  if (!parsed.ok) {
    return {
      success: false,
      message: `container-apt-pins: ${containerfile}: ${parsed.error}`,
    };
  }
  if (parsed.pins.length === 0) {
    return {
      success: true,
      message: `container-apt-pins: ${containerfile} pins no apt package`,
      data: { kind: "ok" },
    };
  }
  const names = parsed.pins.map(describePin).join(", ");
  const outcome = await checkAptPins(parsed.pins, deps.runnerFor(runtime));
  switch (outcome.kind) {
    case "ok":
      return {
        success: true,
        message: `container-apt-pins: every pin resolves: ${names}`,
        data: outcome,
      };
    case "unreachable":
      return {
        success: false,
        message: `container-apt-pins: the package lists could not be ` +
          `fetched, so nothing was checked:\n${outcome.detail}`,
        data: outcome,
      };
    case "error":
      return {
        success: false,
        message: `container-apt-pins: apt could not install the pins:\n` +
          outcome.detail,
        data: outcome,
      };
    case "missing": {
      let line = "";
      if (wantNotify && repo !== undefined) {
        try {
          line = `\n${await notify(
            repo,
            containerfile,
            outcome,
            stringArg(args, "run-url"),
            deps,
          )}`;
        } catch (error) {
          line = `\nthe refresh issue could not be filed: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      }
      return {
        success: false,
        message: `container-apt-pins: no longer on the mirror: ${
          outcome.missing.map(describePin).join(", ")
        }\n${outcome.detail}${line}`,
        data: outcome,
      };
    }
  }
}

export const containerAptPinsCommand: Command = {
  name: "container-apt-pins",
  description:
    "Check the Containerfile's exact apt pins still resolve on the mirror (Issue #6279)",
  execute: (args) => runContainerAptPins(args),
};
