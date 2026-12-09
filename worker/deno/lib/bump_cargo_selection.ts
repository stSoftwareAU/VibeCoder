/** Native Cargo selection and shared advisory qualification for optional refreshes. */
import type { Result } from "../types.ts";
import { selectCargoGraph } from "./cargo_age_selection.ts";
import { fetchCrateIndex } from "./crates_sparse_index.ts";
import { defaultOsvScanDeps, type OsvScanDeps } from "./osv_advisory_scan.ts";
import { runAdvisoryQualify } from "./advisory_qualify.ts";
import { isSafeRepoRelativePath } from "./dependency_lock_regen.ts";
import type { runGitCommand } from "./git_timeout.ts";
import { commandOutputWithTimeout } from "./subprocess_timeout.ts";
import { buildUntrustedCommandEnv } from "./untrusted_command_env.ts";
import { redactSecrets } from "./secret_redaction.ts";
import { DEPENDENCY_SELECTION_GATE_MARKER } from "./failure_diagnosis.ts";
import { readConfinedTextFile } from "./configured_dependency_age.ts";
import { parseCargoLockInventory } from "./cargo_lock_inventory.ts";
import {
  findQuarantineExemption,
  type QuarantineExemptionDeps,
  quarantineExemptionDepsFrom,
} from "./quarantine_exemption.ts";

/** Largest Cargo manifest or lockfile the refresh will load (16 MiB). */
export const MAX_CARGO_FILE_BYTES = 16 * 1024 * 1024;

export interface BumpCargoSelectionDeps {
  git: typeof runGitCommand;
  registry: OsvScanDeps;
  index: typeof fetchCrateIndex;
  runCargo: (
    cwd: string,
    args: string[],
  ) => Promise<{ code: number; output: string }>;
}

export function defaultBumpCargoSelectionDeps(
  git: typeof runGitCommand,
): BumpCargoSelectionDeps {
  return {
    git,
    registry: defaultOsvScanDeps(),
    index: fetchCrateIndex,
    runCargo: async (cwd, args) => {
      const result = await commandOutputWithTimeout("cargo", {
        args,
        cwd,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        env: buildUntrustedCommandEnv(),
        clearEnv: true,
        timeoutMs: 120_000,
      });
      return {
        code: result.code,
        output: new TextDecoder().decode(result.stdout) +
          new TextDecoder().decode(result.stderr),
      };
    },
  };
}

/** Existing files only: normalise the identifier, resolve symlinks, then confine. */
async function checkedFile(cwd: string, relative: string): Promise<string> {
  if (!isSafeRepoRelativePath(relative)) {
    throw new Error("Unsafe Cargo refresh path");
  }
  const root = await Deno.realPath(cwd);
  const path = await Deno.realPath(`${root}/${relative}`);
  if (!path.startsWith(`${root}/`)) {
    throw new Error("Cargo refresh path escapes the repository");
  }
  return path;
}

/**
 * Whether a crate release is a security fix that may skip the window: an
 * advisory names it as the fix, or it replaces a yanked version the saved
 * graph holds. Advisory and registry answers are cached per crate.
 */
function securityFixCheck(
  savedLock: string,
  exemptionDeps: QuarantineExemptionDeps,
): (name: string, version: string) => Promise<boolean> {
  const saved = parseCargoLockInventory(savedLock).packages;
  const fixes = new Map<string, Promise<Map<string, string[]>>>();
  const listings = new Map<
    string,
    ReturnType<QuarantineExemptionDeps["crateVersions"]>
  >();
  const cached: QuarantineExemptionDeps = {
    advisoryFixes: (ecosystem, name) => {
      const key = `${ecosystem}:${name}`;
      if (!fixes.has(key)) {
        fixes.set(key, exemptionDeps.advisoryFixes(ecosystem, name));
      }
      return fixes.get(key)!;
    },
    crateVersions: (name) => {
      if (!listings.has(name)) {
        listings.set(name, exemptionDeps.crateVersions(name));
      }
      return listings.get(name)!;
    },
  };
  return async (name, version) =>
    (await findQuarantineExemption({
      ecosystem: "crates.io",
      name,
      version,
      replaced: saved.filter((p) =>
        p.ecosystem === "crates.io" && p.name === name && p.version !== version
      ).map((p) => p.version),
    }, cached)) !== null;
}

/**
 * Qualify changed Cargo lockfiles against the checkpoint. Try at most sixteen
 * native version selections per lockfile, then let the caller restore the
 * saved graph. Shared #5717 qualification owns advisories and retained yanks.
 */
export async function qualifyCargoRefresh(
  cwd: string,
  files: string[],
  hours: number,
  cutoffMs: number | undefined,
  deps: BumpCargoSelectionDeps,
): Promise<Result<void>> {
  try {
    const locks = files.filter((f) =>
      f === "Cargo.lock" || f.endsWith("/Cargo.lock")
    );
    if (locks.length === 0) return { ok: true, value: undefined };
    const listed = await deps.git(["ls-files", "-z"], { cwd });
    if (!listed.ok || listed.value.code !== 0) {
      throw new Error("Cannot inventory Cargo manifests");
    }
    for (const file of locks) {
      const lockPath = await checkedFile(cwd, file);
      const base = await deps.git(["show", `HEAD:${file}`], { cwd });
      if (!base.ok || base.value.code !== 0) {
        throw new Error(`Cannot read saved Cargo graph ${file}`);
      }
      const prefix = file.slice(0, -"Cargo.lock".length);
      const manifests = listed.value.stdout.split("\0").filter((f) =>
        f.startsWith(prefix) &&
        (f === "Cargo.toml" || f.endsWith("/Cargo.toml"))
      );
      if (!manifests.includes(`${prefix}Cargo.toml`)) {
        throw new Error(`Cargo.toml is missing for ${file}`);
      }
      const exempt = securityFixCheck(
        base.value.stdout,
        quarantineExemptionDepsFrom(deps.registry),
      );
      const manifestText = new Map<string, string>();
      for (const manifest of manifests) {
        await checkedFile(cwd, manifest);
        manifestText.set(
          manifest,
          await readConfinedTextFile(cwd, manifest, MAX_CARGO_FILE_BYTES),
        );
      }
      const result = await selectCargoGraph({
        baseline: base.value.stdout,
        hours,
        cutoffMs,
        now: deps.registry.now,
        maxAttempts: 16,
      }, {
        exempt,
        readLock: () => readConfinedTextFile(cwd, file, MAX_CARGO_FILE_BYTES),
        writeLock: (text) => Deno.writeTextFile(lockPath, text),
        resolve: (name, version, precise) =>
          deps.runCargo(`${cwd}/${prefix}`, [
            "update",
            "-p",
            `${name}@${version}`,
            "--precise",
            precise,
          ]),
        versions: async (name) => {
          const [dates, index] = await Promise.all([
            deps.registry.fetchCrateVersions(name),
            deps.index(name),
          ]);
          return Object.fromEntries(
            Object.entries(dates).map(([version, info]) => {
              const entry = index[version];
              if (!entry) {
                throw new Error(
                  `Sparse index has no verified entry for ${name}@${version}`,
                );
              }
              return [version, {
                ...info,
                yanked: info.yanked || entry.yanked,
              }];
            }),
          );
        },
        qualify: (candidate) =>
          runAdvisoryQualify({
            baseLock: "saved/Cargo.lock",
            candidateLock: file,
            inventory: file,
            minimumAgeHours: String(hours),
            manifests: manifests.join(","),
          }, {
            readTextFile: (path) => {
              if (path === "saved/Cargo.lock") {
                return Promise.resolve(base.value.stdout);
              }
              if (path === file) return Promise.resolve(candidate);
              const manifest = manifestText.get(path);
              if (manifest === undefined) {
                throw new Error("Unexpected Cargo qualification input");
              }
              return Promise.resolve(manifest);
            },
            appendTextFile: () => {
              throw new Error(
                "Cargo refresh qualification does not write reports",
              );
            },
            osv: deps.registry,
            fetchCrateIndex: deps.index,
          }),
      });
      if (result.kind !== "qualified") {
        return {
          ok: false,
          error: new Error(
            redactSecrets(
              `${DEPENDENCY_SELECTION_GATE_MARKER}: Cargo selection ${result.kind}: ${result.reason}${
                result.eligibleAt
                  ? `; earliest eligibility ${result.eligibleAt}`
                  : ""
              }`,
            ),
          ),
        };
      }
    }
    return { ok: true, value: undefined };
  } catch (error) {
    return {
      ok: false,
      error: new Error(
        redactSecrets(
          `${DEPENDENCY_SELECTION_GATE_MARKER}: Cargo selection unknown: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ),
      ),
    };
  }
}
