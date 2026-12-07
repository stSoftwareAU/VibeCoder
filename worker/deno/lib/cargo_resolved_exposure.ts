/** Native Cargo feature and activation exposure for advisory qualification. */
import {
  defaultRunner,
  type LockCommandRunner,
} from "./dependency_lock_regen.ts";
import { parseCargoLockInventory } from "./cargo_lock_inventory.ts";
import { redactSecrets } from "./secret_redaction.ts";

const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Read Cargo metadata v1, preserving active features and reverse resolved paths.
 * Package IDs and absolute checkout paths are opaque; path crates use names so
 * different checkout locations and workspace version bumps compare equally.
 */
export function parseCargoResolvedExposure(
  text: string,
  mode: "default" | "all-features",
): Map<string, string[]> {
  const body: unknown = JSON.parse(text);
  const fail = (field: string): never => {
    throw new Error(`Cargo metadata is malformed: ${field}`);
  };
  if (!record(body) || body.version !== 1 || !Array.isArray(body.packages)) {
    return fail("version/packages");
  }
  if (!record(body.resolve) || !Array.isArray(body.resolve.nodes)) {
    return fail("resolve.nodes (full dependency resolution is required)");
  }
  if (
    !Array.isArray(body.workspace_members) ||
    body.workspace_members.length === 0
  ) {
    return fail("workspace_members");
  }
  const packages = new Map<string, { token: string; key: string | null }>();
  for (const pkg of body.packages) {
    if (
      !record(pkg) || typeof pkg.id !== "string" ||
      typeof pkg.name !== "string" ||
      typeof pkg.version !== "string" ||
      (pkg.source !== null && typeof pkg.source !== "string")
    ) return fail("package identity/source");
    if (packages.has(pkg.id)) return fail("duplicate package id");
    const registry =
      pkg.source === "registry+https://github.com/rust-lang/crates.io-index" ||
      pkg.source === "sparse+https://index.crates.io/";
    packages.set(pkg.id, {
      token: pkg.source === null
        ? pkg.name
        : JSON.stringify([pkg.name, pkg.version, pkg.source]),
      key: registry ? `${pkg.name}@${pkg.version}` : null,
    });
  }
  const nodes = new Map<
    string,
    { features: string[]; parents: { id: string; token: string }[] }
  >();
  for (const node of body.resolve.nodes) {
    if (
      !record(node) || typeof node.id !== "string" || !packages.has(node.id) ||
      !Array.isArray(node.features) || !node.features.every((v) =>
        typeof v === "string"
      ) ||
      !Array.isArray(node.deps)
    ) return fail("resolve node id/features/deps");
    if (nodes.has(node.id)) return fail("duplicate resolve node");
    nodes.set(node.id, { features: node.features, parents: [] });
  }
  for (const member of body.workspace_members) {
    if (typeof member !== "string" || !nodes.has(member)) {
      return fail("unresolved workspace member");
    }
  }
  for (const node of body.resolve.nodes) {
    for (const dep of node.deps) {
      if (
        !record(dep) || typeof dep.name !== "string" ||
        typeof dep.pkg !== "string" ||
        !nodes.has(dep.pkg) || !Array.isArray(dep.dep_kinds) ||
        dep.dep_kinds.length === 0
      ) return fail("resolve dependency");
      for (const kind of dep.dep_kinds) {
        if (
          !record(kind) ||
          ![null, "normal", "dev", "build"].includes(
            kind.kind as string | null,
          ) ||
          (kind.target !== null && typeof kind.target !== "string")
        ) return fail("dependency kind/target");
        nodes.get(dep.pkg)!.parents.push({
          id: node.id,
          token: JSON.stringify([
            mode,
            "edge",
            packages.get(node.id)!.token,
            packages.get(dep.pkg)!.token,
            dep.name,
            kind.kind,
            kind.target,
          ]),
        });
      }
    }
  }
  const result = new Map<string, string[]>();
  for (const [id, pkg] of packages) {
    if (pkg.key === null || !nodes.has(id)) continue;
    const seen = new Set<string>();
    const tokens = new Set<string>();
    const pending = [id];
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      const node = nodes.get(current)!;
      tokens.add(
        JSON.stringify([mode, "active", packages.get(current)!.token]),
      );
      for (const feature of node.features) {
        tokens.add(JSON.stringify([
          mode,
          "feature",
          packages.get(current)!.token,
          feature,
        ]));
      }
      for (const parent of node.parents) {
        tokens.add(parent.token);
        pending.push(parent.id);
      }
    }
    if (result.has(pkg.key)) return fail("ambiguous registry package identity");
    result.set(pkg.key, [...tokens].sort());
  }
  return result;
}

/** Resolve both feature scopes with Cargo itself; neither command rewrites the lock. */
export async function readCargoResolvedExposure(
  lockPath: string,
  run: LockCommandRunner = defaultRunner,
): Promise<Map<string, string[]>> {
  const absolute = await Deno.realPath(lockPath);
  const cwd = absolute.slice(0, absolute.lastIndexOf("/"));
  const before = await Deno.readTextFile(absolute);
  const inventory = parseCargoLockInventory(before);
  const result = new Map(
    inventory.packages.map((p) => [`${p.name}@${p.version}`, [] as string[]]),
  );
  for (const mode of ["default", "all-features"] as const) {
    const output = await run({
      bin: "cargo",
      args: [
        "metadata",
        "--locked",
        "--format-version",
        "1",
        ...(mode === "all-features" ? ["--all-features"] : []),
      ],
      cwd,
      timeoutMs: 120_000,
      lockPath,
    });
    if (output.code !== 0) {
      throw new Error(
        redactSecrets(
          `cargo metadata (${mode}) failed: ${
            output.stderr.trim() || `exit ${output.code}`
          }`,
        ),
      );
    }
    const exposure = parseCargoResolvedExposure(output.stdout, mode);
    for (const [key, tokens] of result) {
      tokens.push(...(exposure.get(key) ?? []));
    }
  }
  if (await Deno.readTextFile(absolute) !== before) {
    throw new Error("Cargo.lock changed during native metadata resolution");
  }
  return result;
}
