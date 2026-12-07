/** Structural capabilities required of a repository-owned fleet advisory workflow. */
import { parse } from "@std/yaml/parse";
import { readOnBlock } from "./workflow_trigger_scanner.ts";
import {
  commandIndex,
  reachableCommands,
  removeQuotes,
} from "./shell_command_words.ts";
import { parseArgs } from "./command_args.ts";

export const FLEET_ADVISORY_GROUPS = [
  ["Fresh base and candidate qualification"],
  ["Trusted default-branch reporting"],
  ["Parallel complete inventories"],
  ["Repository-owned gate snapshot"],
];

const obj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const compact = (v: unknown): string => {
  if (typeof v !== "string") return "";
  let text = v.trim();
  if (text.startsWith("${{") && text.endsWith("}}")) text = text.slice(3, -2);
  return [...text].filter((c) => !" \n\r\t".includes(c)).join("");
};
const PR =
  "github.event_name=='pull_request'&&!github.event.pull_request.draft";
const REPORT =
  "github.event_name=='schedule'||(github.event_name=='workflow_dispatch'&&github.ref==format('refs/heads/{0}',github.event.repository.default_branch))";
const GATE_PATH = "quality/fleet-advisory.js";

/** Return the capability groups not established by parsed structure and reachable commands. */
export function assessFleetAdvisoryWorkflow(text: string): string[][] {
  let value: unknown;
  try {
    value = parse(text);
  } catch {
    return FLEET_ADVISORY_GROUPS;
  }
  if (!obj(value) || !obj(value.jobs)) return FLEET_ADVISORY_GROUPS;
  const on = readOnBlock(value);
  const events = obj(on) ? on : {};
  const jobs = value.jobs;
  const job = (name: string) => obj(jobs[name]) ? jobs[name] : {};
  const qualify = job("qualify"),
    track = job("track"),
    inventory = job("inventory");
  const aggregate = job("qualification");
  const commands = (j: Record<string, unknown>) =>
    (Array.isArray(j.steps) ? j.steps : []).flatMap((s) =>
      obj(s) && typeof s.run === "string"
        ? reachableCommands(s.run).map((command) => ({
          ...command,
          step: s,
          words: command.words.map(removeQuotes),
        }))
        : []
    );
  const mode = (j: Record<string, unknown>, name: string) =>
    commands(j).filter(({ words }) =>
      words[commandIndex(words)] === "deno" && words.includes(GATE_PATH) &&
      words[words.indexOf(GATE_PATH) + 1] === name
    );
  const q = mode(qualify, "qualify"),
    t = mode(track, "track"),
    i = mode(inventory, "inventory");
  const args = (words: string[]) =>
    parseArgs(words.slice(words.indexOf(GATE_PATH) + 1)).args;
  const readonly = (j: Record<string, unknown>) =>
    obj(j.permissions) && j.permissions.contents === "read" &&
    Object.entries(j.permissions).every(([scope, level]) =>
      scope === "contents" || level === "none" ||
      (scope === "issues" && level === "read")
    );
  const missing: string[][] = [];
  const steps = (j: Record<string, unknown>) =>
    Array.isArray(j.steps) ? j.steps.filter(obj) : [];
  const checkouts = (j: Record<string, unknown>) =>
    steps(j).filter((s) =>
      typeof s.uses === "string" && s.uses.startsWith("actions/checkout@")
    );
  const freshCheckout = (j: Record<string, unknown>) => {
    const c = checkouts(j);
    return c.length === 2 && obj(c[0]!.with) && c[0]!.with.ref === undefined &&
      c[0]!.with.path === undefined &&
      c[0]!.with["persist-credentials"] === false &&
      obj(c[1]!.with) &&
      c[1]!.with.ref === "${{ github.event.pull_request.base.sha }}" &&
      c[1]!.with.path === "base" &&
      c[1]!.with["persist-credentials"] === false &&
      c.every((s) => s.if === undefined);
  };
  const pr = events.pull_request;
  const noPaths = "pull_request" in events &&
    (!obj(pr) || !("paths" in pr || "paths-ignore" in pr));
  const strictStep = (step: Record<string, unknown>) => {
    if (
      typeof step.run !== "string" || step.if !== undefined ||
      (step["continue-on-error"] !== undefined &&
        step["continue-on-error"] !== false)
    ) return false;
    const list = reachableCommands(step.run);
    const [set, command] = list;
    return list.length === 2 && set?.words.join(" ") === "set -euo pipefail" &&
      !!command?.certain &&
      !command.condition && !command.groupSwallowed &&
      !command.errexitIgnored && !command.inLoop &&
      command.subshells.length === 0 && ["", "\n"].includes(command.next);
  };
  const aggregateSteps = steps(aggregate);
  const aggregateStep = aggregateSteps[0];
  const aggregateNeeds = aggregate.needs;
  const trackCheckouts = checkouts(track);
  const trackCheckout = trackCheckouts[0];
  const completeResult = readonly(aggregate) &&
    compact(aggregate.if) === `always()&&${PR}` &&
    Array.isArray(aggregateNeeds) && aggregateNeeds.length === 2 &&
    ["inventory", "qualify"].every((id) => aggregateNeeds.includes(id)) &&
    aggregateSteps.length === 1 && aggregateStep?.if === undefined &&
    aggregateStep?.["continue-on-error"] === undefined &&
    obj(aggregateStep?.env) &&
    aggregateStep.env.INVENTORY_RESULT === "${{ needs.inventory.result }}" &&
    aggregateStep.env.QUALIFY_RESULT === "${{ needs.qualify.result }}" &&
    typeof aggregateStep.run === "string" &&
    aggregateStep.run.trim() ===
      'set -euo pipefail\ntest "$INVENTORY_RESULT" = success\ntest "$QUALIFY_RESULT" = success' &&
    aggregate["continue-on-error"] === undefined;
  if (
    !noPaths || !readonly(value) || "defaults" in value ||
    !freshCheckout(qualify) || !completeResult || "push" in events ||
    "pull_request_target" in events || compact(qualify.if) !== PR ||
    !readonly(qualify) ||
    q.length !== 1 || args(q[0]!.words)["base-root"] !== "base" ||
    args(q[0]!.words).inventory !== "$INVENTORY" ||
    !obj(q[0]!.step.env) ||
    q[0]!.step.env.INVENTORY !== "${{ matrix.inventory }}" ||
    "working-directory" in q[0]!.step || "defaults" in qualify ||
    !strictStep(q[0]!.step) || qualify["continue-on-error"] === true
  ) missing.push(FLEET_ADVISORY_GROUPS[0]!);
  const reporting = obj(track.permissions) &&
    track.permissions.contents === "read" &&
    track.permissions.issues === "write" &&
    Object.entries(track.permissions).every(([scope, level]) =>
      ["contents", "issues"].includes(scope) || level === "none"
    );
  if (
    !("schedule" in events) || !("workflow_dispatch" in events) ||
    compact(track.if) !== REPORT || !reporting ||
    !obj(track.concurrency) ||
    track.concurrency.group !== "dependency-advisory-tracking" ||
    track.concurrency["cancel-in-progress"] !== false ||
    !obj(track.env) ||
    track.env.ADVISORY_DEFAULT_BRANCH !==
      "${{ github.event.repository.default_branch }}" ||
    t.length !== 1 || !strictStep(t[0]!.step) ||
    trackCheckouts.length !== 1 || !obj(trackCheckout?.with) ||
    trackCheckout.with.ref !== undefined ||
    compact(
        obj(value.concurrency) ? value.concurrency["cancel-in-progress"] : "",
      ) !== "github.event_name=='pull_request'" ||
    Object.entries(jobs).some(([name, j]) =>
      name !== "track" && obj(j) && obj(j.permissions) &&
      Object.values(j.permissions).includes("write")
    )
  ) missing.push(FLEET_ADVISORY_GROUPS[1]!);
  const strategy = obj(qualify.strategy) ? qualify.strategy : {};
  const matrix = obj(strategy.matrix) ? strategy.matrix : {};
  if (
    !readonly(inventory) || compact(inventory.if) !== PR ||
    !freshCheckout(inventory) ||
    !i.some(({ words, certain, condition }) =>
      certain && !condition && args(words)["base-root"] === "base"
    ) ||
    strategy["fail-fast"] !== false || Object.keys(matrix).length !== 1 ||
    matrix.inventory !==
      "${{ fromJSON(needs.inventory.outputs.inventories) }}" ||
    !(qualify.needs === "inventory" ||
      (Array.isArray(qualify.needs) && qualify.needs.includes("inventory")))
  ) missing.push(FLEET_ADVISORY_GROUPS[2]!);
  if (
    q.length === 0 || t.length === 0 || i.length === 0 ||
    commands(qualify).some(({ words }) =>
      words.some((word) =>
        word.startsWith("https://") || word.startsWith("jsr:")
      )
    )
  ) missing.push(FLEET_ADVISORY_GROUPS[3]!);
  return missing;
}
