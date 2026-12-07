/** Repository-owned fleet audit entry point, bundled from the shared owners. */
import { parseArgs } from "./command_args.ts";
import {
  type AdvisoryQualifyDeps,
  lockKind,
  runAdvisoryQualify,
} from "./advisory_qualify.ts";
import { type AdvisoryTrackDeps, runAdvisoryTrack } from "./advisory_track.ts";
import { isSafeRepoRelativePath } from "./dependency_lock_regen.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { stripJsonc } from "./jsonc.ts";
import { DEPENDENCY_QUALIFICATION_FAILURE_MARKER } from "./failure_diagnosis.ts";

export interface FleetAdvisoryDeps {
  readTextFile: (path: string) => Promise<string>;
  /** Tracked files in one checkout, relative to that checkout. */
  listFiles: (root: string) => Promise<string[]>;
  qualify: AdvisoryQualifyDeps;
  /** Absent in a PR process; only the trusted reporting entry point supplies it. */
  track: AdvisoryTrackDeps | null;
}

interface Policy {
  exclude: string[];
  cargoMinimumAgeHours?: number;
  trustedAuthors?: string[];
}

const at = (root: string, path: string) =>
  root === "." ? path : `${root}/${path}`;
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

async function policy(root: string, deps: FleetAdvisoryDeps): Promise<Policy> {
  let text: string;
  try {
    text = await deps.readTextFile(at(root, "quality/dependency-audit.json"));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { exclude: [] };
    throw error;
  }
  const value: unknown = JSON.parse(stripJsonc(text));
  if (
    !object(value) ||
    Object.keys(value).some((key) =>
      !["exclude", "cargoMinimumAgeHours", "trustedAuthors"].includes(key)
    )
  ) {
    throw new Error(
      "dependency-audit.json must be an object with only exclude, cargoMinimumAgeHours and trustedAuthors",
    );
  }
  const exclude = value.exclude ?? [];
  if (
    !Array.isArray(exclude) ||
    !exclude.every((path) =>
      typeof path === "string" && isSafeRepoRelativePath(path) &&
      lockKind(path) !== null
    )
  ) {
    throw new Error(
      "dependency-audit.json exclude must list exact repository-relative lockfile paths",
    );
  }
  const hours = value.cargoMinimumAgeHours;
  if (
    hours !== undefined &&
    (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0)
  ) {
    throw new Error(
      "dependency-audit.json cargoMinimumAgeHours must be a non-negative number",
    );
  }
  const authors = value.trustedAuthors;
  if (
    authors !== undefined &&
    (!Array.isArray(authors) ||
      !authors.every((author) =>
        typeof author === "string" && author.trim() !== "" &&
        author.length <= 100
      ))
  ) {
    throw new Error(
      "dependency-audit.json trustedAuthors must list non-blank logins",
    );
  }
  return {
    exclude,
    ...(hours === undefined ? {} : { cargoMinimumAgeHours: hours as number }),
    ...(authors === undefined ? {} : { trustedAuthors: authors as string[] }),
  };
}

async function inventories(
  root: string,
  settings: Policy,
  deps: FleetAdvisoryDeps,
): Promise<string[]> {
  const files = await deps.listFiles(root);
  const locks = files.filter((path) => lockKind(path) !== null);
  if (locks.some((path) => !isSafeRepoRelativePath(path))) {
    throw new Error("git returned an invalid inventory path");
  }
  return locks.filter((path) => !settings.exclude.includes(path));
}

async function denoConfig(
  root: string,
  inventory: string,
  deps: FleetAdvisoryDeps,
): Promise<string> {
  const dir = inventory.includes("/")
    ? inventory.slice(0, inventory.lastIndexOf("/") + 1)
    : "";
  for (const name of ["deno.json", "deno.jsonc"]) {
    const path = at(root, `${dir}${name}`);
    try {
      await deps.readTextFile(path);
      return path;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  throw new Error(`no base Deno age configuration for ${inventory}`);
}

/** Dispatch discovery, PR qualification or trusted reporting through the existing owners. */
export async function runFleetAdvisory(
  args: string[],
  deps: FleetAdvisoryDeps,
): Promise<{ success: boolean; message: string }> {
  try {
    const parsed = parseArgs(args);
    const baseRoot = typeof parsed.args["base-root"] === "string"
      ? parsed.args["base-root"]
      : ".";
    const settings = await policy(baseRoot, deps);
    if (parsed.command === "inventory") {
      const roots = baseRoot === "." ? ["."] : [baseRoot, "."];
      const paths = [
        ...new Set(
          (await Promise.all(
            roots.map((root) => inventories(root, settings, deps)),
          )).flat(),
        ),
      ].sort();
      if (paths.length === 0) {
        throw new Error("no supported dependency inventories were found");
      }
      return {
        success: true,
        message: JSON.stringify({
          inventories: paths,
          excluded: settings.exclude,
        }),
      };
    }
    if (parsed.command === "qualify") {
      const inventory = parsed.args.inventory;
      if (
        typeof inventory !== "string" || !isSafeRepoRelativePath(inventory) ||
        lockKind(inventory) === null
      ) {
        throw new Error(
          "--inventory must name a repository-relative deno.lock or Cargo.lock",
        );
      }
      if (settings.exclude.includes(inventory)) {
        throw new Error(
          `inventory ${inventory} is explicitly excluded, not qualified`,
        );
      }
      const options = {
        baseLock: at(baseRoot, inventory),
        candidateLock: inventory,
        inventory,
        ...(lockKind(inventory) === "deno.lock"
          ? { config: await denoConfig(baseRoot, inventory, deps) }
          : {
            minimumAgeHours: settings.cargoMinimumAgeHours === undefined
              ? undefined
              : String(settings.cargoMinimumAgeHours),
          }),
      };
      const result = await runAdvisoryQualify(options, deps.qualify);
      return result.success ? result : {
        ...result,
        message: `${DEPENDENCY_QUALIFICATION_FAILURE_MARKER} ${
          redactSecrets(result.message)
        }`,
      };
    }
    if (parsed.command === "track") {
      if (deps.track === null) {
        throw new Error(
          "tracking writes require a trusted default-branch reporting process",
        );
      }
      const locks = await inventories(".", settings, deps);
      if (locks.length === 0) {
        throw new Error("no supported dependency inventories were found");
      }
      return await runAdvisoryTrack({
        repo: typeof parsed.args.repo === "string"
          ? parsed.args.repo
          : undefined,
        locks: locks.join(","),
        cargoMinimumAgeHours: settings.cargoMinimumAgeHours,
        trustedAuthor: settings.trustedAuthors?.join(","),
      }, deps.track);
    }
    throw new Error("expected inventory, qualify or track command");
  } catch (error) {
    return {
      success: false,
      message: `${DEPENDENCY_QUALIFICATION_FAILURE_MARKER} ${
        redactSecrets(error instanceof Error ? error.message : String(error))
      }`,
    };
  }
}
