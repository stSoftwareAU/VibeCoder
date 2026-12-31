/** Cargo metadata validation for CI; host bootstrap parity uses shared fixtures. */
import { parse } from "@iarna/toml";

export function stableVersion(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value)
  ) {
    throw new Error("expected a stable major.minor.patch package version");
  }
  return value;
}

export function packageVersion(text: string): string {
  const metadata = parse(text);
  const pkg = metadata.package;
  if (
    !pkg || typeof pkg !== "object" || Array.isArray(pkg) ||
    pkg instanceof Date ||
    pkg.name !== "vibecoder"
  ) {
    throw new Error("expected package vibecoder");
  }
  return stableVersion(pkg.version);
}

export function compareVersions(a: string, b: string): number {
  const left = stableVersion(a).split(".").map(BigInt);
  const right = stableVersion(b).split(".").map(BigInt);
  for (let i = 0; i < 3; i++) {
    if (left[i]! < right[i]!) return -1;
    if (left[i]! > right[i]!) return 1;
  }
  return 0;
}
