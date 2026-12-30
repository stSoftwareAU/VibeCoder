/**
 * Entry point of the agent's git `pre-push` hook (Issue #3394).
 *
 * The hook runs it as `deno run --quiet --config <worker>/deno.json --frozen
 * --lock <worker>/deno.lock --allow-read --allow-write=<tmp> --allow-run
 * --allow-env pre_push_gate_cli.ts --spec <path> [-- <remote> <url>]`, using
 * the trusted worker config and an explicit frozen lock. The import graph also
 * keeps working for the owning checkout under `--no-config --no-lock`, which
 * `shellcheck_publication_test.ts` exercises. Dependency lookups dynamically
 * load the scanner and authorisation through the trusted worker import map.
 *
 * The per-run JSON spec binds `preFlightCommands`, optional `ciCargo` and
 * `compareRef` to its canonical checkout root (`cwd`). It also carries the
 * claiming `repository` and a command-only `preFlightByRepo` snapshot from the
 * worker. A push from another checkout resolves its own CI scan, configured
 * commands and default-branch comparison after manifest authorisation; lookup
 * failures block rather than reuse the owning checkout's inputs.
 * `compareRef` is the PR base (`origin/<branch>`, or `""` when a comparison is
 * required but the base is unknown): a CI cargo failure the base already has is
 * no verdict on the push, and an unavailable comparison is infrastructure.
 * For the owner, the same base (else its default branch) places the fork commit a
 * failing `deno test` is compared at (Issue #4930).
 * A missing or invalid spec, unreadable stdin or any thrown error blocks the
 * push (exit 1). Git's own hook arguments (remote name, URL) are read for one
 * case only (Issue #6301): a checkout other than the claimed one whose
 * configured `remote.origin.url` is a local path or `file://` URL, pushing to a
 * destination git reports as local too, is a test fixture pushing to a bare
 * remote on this machine. That publishes nothing, so it is let through without
 * the dependency lookup. Git passes the hook the final URL after `insteadOf` and
 * `pushInsteadOf`, so a network alias rewritten to a local path counts as local,
 * and a GitHub `origin` redirected to a local path still needs authorisation.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import type { Result } from "../types.ts";
import type { CiCargoScan } from "./ci_cargo_checks.ts";
import { parsePreFlightCommands } from "./repo_config.ts";
import { installConsoleRedaction } from "./console_redaction.ts";
import { runPrePushGate } from "./pre_push_gate.ts";
import { resolveLocalDefaultBranch } from "./local_default_branch.ts";
import { runGitCommand } from "./git_timeout.ts";
import { isAbsolute } from "node:path";
import { isValidRepoSlug } from "./repo_slug.ts";

/** Injectable seams. */
export interface PrePushCliDeps {
  readStdin?: () => Promise<string>;
  cwd?: () => string;
  checkoutRoot?: (cwd: string) => Promise<string>;
  gate?: typeof runPrePushGate;
  writeErr?: (text: string) => void;
  /** The checkout's default branch, or null when unknown. */
  defaultBranch?: (cwd: string) => Promise<string | null>;
  /** The checkout's configured `remote.origin.url`, or null when unreadable. */
  originUrl?: (cwd: string) => Promise<string | null>;
}

/**
 * Whether a git URL names a repository on this machine (Issue #6301): an
 * absolute or `./`/`../` path, or a `file:///` URL. Anything else, including
 * a transport helper (`ext::`), an scp-like `host:path` or a missing value,
 * is not.
 */
export function isLocalGitUrl(url: string | null | undefined): boolean {
  if (url === null || url === undefined || url === "") return false;
  if (url.includes("::") || /[\0\r\n]/.test(url)) return false;
  if (url.toLowerCase().startsWith("file:///")) return true;
  return url.startsWith("/") || url.startsWith("./") || url.startsWith("../");
}

/** `remote.origin.url` as configured (not rewritten), or null. */
async function readOriginUrl(cwd: string): Promise<string | null> {
  const result = await runGitCommand(
    ["config", "--get", "remote.origin.url"],
    { cwd },
  );
  return result.ok && result.value.code === 0
    ? result.value.stdout.trim()
    : null;
}

interface PrePushSpec {
  cwd: string;
  repository?: string;
  preFlightByRepo: Record<string, string[]>;
  preFlightCommands: string[];
  timeoutSeconds?: number;
  ciCargo?: CiCargoScan;
  compareRef?: string;
}

async function readSpec(path: string): Promise<Result<PrePushSpec, string>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await Deno.readTextFile(path));
  } catch (error) {
    return {
      ok: false,
      error: `cannot read pre-push spec ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "pre-push spec must be a JSON object" };
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.cwd !== "string" || !isAbsolute(record.cwd)) {
    return {
      ok: false,
      error: "pre-push spec cwd must be an absolute checkout path",
    };
  }
  if (record.repository !== undefined && !isValidRepoSlug(record.repository)) {
    return {
      ok: false,
      error: "pre-push spec repository must be an owner/repo slug",
    };
  }
  const rawConfigs = record.preFlightByRepo;
  if (
    typeof rawConfigs !== "object" || rawConfigs === null ||
    Array.isArray(rawConfigs)
  ) {
    return {
      ok: false,
      error: "pre-push spec preFlightByRepo must be an object",
    };
  }
  const preFlightByRepo: Record<string, string[]> = {};
  for (const [repo, raw] of Object.entries(rawConfigs)) {
    if (!isValidRepoSlug(repo)) {
      return {
        ok: false,
        error: "preFlightByRepo key must be an owner/repo slug",
      };
    }
    if (!Array.isArray(raw)) {
      return { ok: false, error: `preFlightByRepo ${repo} must be an array` };
    }
    const commands = parsePreFlightCommands(raw);
    if (!commands.ok) {
      return { ok: false, error: `preFlightByRepo ${repo}: ${commands.error}` };
    }
    preFlightByRepo[repo] = commands.value;
  }
  if (!Array.isArray(record.preFlightCommands)) {
    return {
      ok: false,
      error: "pre-push spec preFlightCommands must be an array",
    };
  }
  const commands = parsePreFlightCommands(record.preFlightCommands);
  if (!commands.ok) return { ok: false, error: commands.error };
  const timeout = record.timeoutSeconds;
  if (
    timeout !== undefined &&
    (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout <= 0)
  ) {
    return {
      ok: false,
      error: "timeoutSeconds must be a positive integer",
    };
  }
  const ciCargo = readCiCargo(record.ciCargo);
  if (!ciCargo.ok) return { ok: false, error: ciCargo.error };
  const compareRef = record.compareRef;
  if (compareRef !== undefined && typeof compareRef !== "string") {
    return { ok: false, error: "compareRef must be a string" };
  }
  return {
    ok: true,
    value: {
      cwd: record.cwd,
      repository: record.repository,
      preFlightByRepo,
      preFlightCommands: commands.value,
      timeoutSeconds: timeout,
      ciCargo: ciCargo.value,
      compareRef,
    },
  };
}

/**
 * The `ciCargo` entry of the hook spec, validated shape-only. Absent is not an
 * error; a present but malformed entry blocks the push rather than being run.
 */
function readCiCargo(raw: unknown): Result<CiCargoScan | undefined, string> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "ciCargo must be a JSON object" };
  }
  const record = raw as Record<string, unknown>;
  const rawChecks = record.checks;
  const rawUnverifiable = record.unverifiable;
  if (!Array.isArray(rawChecks)) {
    return { ok: false, error: "ciCargo.checks must be an array" };
  }
  if (rawUnverifiable !== undefined && !Array.isArray(rawUnverifiable)) {
    return { ok: false, error: "ciCargo.unverifiable must be an array" };
  }
  const checks: CiCargoScan["checks"] = [];
  for (const entry of rawChecks) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { ok: false, error: "ciCargo.checks entries must be objects" };
    }
    const check = entry as Record<string, unknown>;
    if (check.kind !== "clippy" && check.kind !== "test-build") {
      return {
        ok: false,
        error: `ciCargo.checks entry has an invalid kind: ${
          JSON.stringify(check.kind)
        }`,
      };
    }
    if (typeof check.workingDirectory !== "string") {
      return {
        ok: false,
        error: "ciCargo.checks entry has a non-string workingDirectory",
      };
    }
    if (
      !Array.isArray(check.argv) ||
      !check.argv.every((word) => typeof word === "string")
    ) {
      return {
        ok: false,
        error: "ciCargo.checks entry has a non-string-array argv",
      };
    }
    if (typeof check.source !== "string") {
      return {
        ok: false,
        error: "ciCargo.checks entry has a non-string source",
      };
    }
    const env: Record<string, string> = {};
    if (check.env !== undefined) {
      if (
        typeof check.env !== "object" || check.env === null ||
        Array.isArray(check.env)
      ) {
        return {
          ok: false,
          error: "ciCargo.checks entry has a non-object env",
        };
      }
      for (
        const [key, value] of Object.entries(
          check.env as Record<string, unknown>,
        )
      ) {
        if (typeof value !== "string") {
          return {
            ok: false,
            error: `ciCargo.checks entry env key ${
              JSON.stringify(key)
            } is not a string`,
          };
        }
        env[key] = value;
      }
    }
    checks.push({
      kind: check.kind,
      workingDirectory: check.workingDirectory,
      argv: check.argv,
      env,
      source: check.source,
    });
  }
  const unverifiable: string[] = [];
  if (rawUnverifiable !== undefined) {
    for (const entry of rawUnverifiable) {
      if (typeof entry !== "string") {
        return {
          ok: false,
          error: "ciCargo.unverifiable entries must be strings",
        };
      }
      unverifiable.push(entry);
    }
  }
  return { ok: true, value: { checks, unverifiable } };
}

/** Run the hook. Returns the process exit code (0 allows the push). */
export async function runPrePushGateCli(
  args: string[],
  deps: PrePushCliDeps = {},
): Promise<number> {
  const writeErr = deps.writeErr ??
    ((text: string) => {
      Deno.stderr.writeSync(new TextEncoder().encode(text));
    });
  const block = (message: string): number => {
    writeErr(`[PRE_PUSH_BLOCKED] ${message}\n`);
    return 1;
  };

  try {
    const specIndex = args.indexOf("--spec");
    const dashDash = args.indexOf("--");
    const specPath =
      specIndex === -1 || (dashDash !== -1 && specIndex > dashDash)
        ? undefined
        : args[specIndex + 1];
    if (!specPath) return block("missing --spec <path> argument");

    const spec = await readSpec(specPath);
    if (!spec.ok) return block(spec.error);

    let stdin: string;
    try {
      stdin = await (deps.readStdin ?? readProcessStdin)();
    } catch (error) {
      return block(
        `cannot read hook input: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const gate = deps.gate ?? runPrePushGate;
    const checkoutRoot = deps.checkoutRoot ?? resolveCheckoutRoot;
    const cwd = await checkoutRoot((deps.cwd ?? Deno.cwd)());
    const owner = await Deno.realPath(spec.value.cwd);
    const ciCargo = spec.value.ciCargo;
    let inputs: Pick<
      Parameters<typeof runPrePushGate>[0],
      "preFlightCommands" | "compareRef" | "findCiCargo"
    > = {
      preFlightCommands: spec.value.preFlightCommands,
      ...(spec.value.compareRef === undefined
        ? {}
        : { compareRef: spec.value.compareRef }),
      ...(ciCargo === undefined ? {} : { findCiCargo: async () => ciCargo }),
    };
    if (cwd !== owner) {
      const destination = dashDash === -1 ? undefined : args[dashDash + 2];
      if (
        destination !== undefined && isLocalGitUrl(destination) &&
        isLocalGitUrl(await (deps.originUrl ?? readOriginUrl)(cwd))
      ) {
        writeErr(
          "[PRE_PUSH] local push from a non-claimed checkout to a remote on this machine: nothing is published, so no dependency lookup is needed (Issue #6301)\n",
        );
        return 0;
      }
      // Loaded only for a different checkout, under the trusted worker import
      // map. The owner's standalone hook keeps its no-config import graph.
      const { dependencyPrePushInputs } = await import("./pre_push_target.ts");
      inputs = await dependencyPrePushInputs(
        cwd,
        spec.value.repository,
        spec.value.preFlightByRepo,
      );
    }
    // A `deno test` failure is compared at the merge-base with the PR's base
    // when the worker handed it over (the spec's `compareRef`, for a CI-fix,
    // PR-feedback, spelling or merge-conflict run), not at the PR's own previous
    // head (where a failure the agent leaves is red too). Otherwise it is the
    // checkout's default branch, the base of nearly every PR; a PR targeting
    // another branch is then compared at its merge-base with the default
    // branch, which can be older than that PR's own base. When neither is known
    // the gate's own fallback applies.
    const handedBase = inputs.compareRef?.startsWith("origin/")
      ? inputs.compareRef.slice("origin/".length)
      : "";
    const baselineBranch = handedBase !== ""
      ? handedBase
      : await (deps.defaultBranch ??
        ((dir: string) => resolveLocalDefaultBranch({ cwd: dir })))(cwd);
    const result = await gate({
      cwd,
      stdin,
      ...(baselineBranch === null ? {} : { baselineBranch }),
      ...inputs,
      timeoutSeconds: spec.value.timeoutSeconds,
    });
    if (!result.ok) {
      writeErr(
        `[PRE_PUSH_BLOCKED] ${result.error.message}\n` +
          "Fix the failure above and push again; never bypass this gate.\n",
      );
      return 1;
    }
    writeErr(
      `pre-push gate passed (${result.value.checksRun.length} changed-file ` +
        `checks, ${inputs.preFlightCommands.length} pre-flight commands)\n`,
    );
    return 0;
  } catch (error) {
    return block(error instanceof Error ? error.message : String(error));
  }
}

/** Git selects the checkout, then realPath makes symlink spellings comparable. */
async function resolveCheckoutRoot(cwd: string): Promise<string> {
  const result = await runGitCommand(["rev-parse", "--show-toplevel"], { cwd });
  if (!result.ok) throw result.error;
  if (result.value.code !== 0) {
    throw new Error(
      `cannot resolve pre-push checkout: ${result.value.stderr.trim()}`,
    );
  }
  return await Deno.realPath(result.value.stdout.trim());
}

async function readProcessStdin(): Promise<string> {
  return await new Response(Deno.stdin.readable).text();
}

if (import.meta.main) {
  installConsoleRedaction();
  Deno.exit(await runPrePushGateCli(Deno.args));
}
