#!/bin/bash
# Build before replacing the installed executable; its --version is the record.
set -euo pipefail

base=${1:?usage: ensure-vibecoder.sh checkout bin-directory}
bin=${2:?usage: ensure-vibecoder.sh checkout bin-directory}
manifest="$base/container/vibecoder/Cargo.toml"
version=$(awk '
  /^\[package\][[:space:]]*$/ { package = 1; next }
  /^\[/ { package = 0 }
  package && /^version[[:space:]]*=/ {
    sub(/^version[[:space:]]*=[[:space:]]*"/, "")
    sub(/"[[:space:]]*(#.*)?$/, "")
    print
  }
' "$manifest")
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "vibecoder: expected a stable package version in $manifest" >&2
  exit 1
fi
installed="$bin/vibecoder"
if [[ -x "$installed" ]] && reported=$("$installed" --version) && [[ "$reported" == "vibecoder $version" ]]; then
  printf '%s\n' "$installed"
  exit 0
fi
for prerequisite in cargo rustc jq; do
  if ! command -v "$prerequisite" >/dev/null 2>&1; then
    echo "vibecoder: install $prerequisite and the pinned Rust toolchain with a C linker before starting this host" >&2
    exit 1
  fi
done
rust=$(jq -er '[.toolchains[] | select(.id == "rust") | .version] | if length == 1 then .[0] else error("expected one Rust pin") end' "$base/container/tools.json")
if [[ ! "$rust" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "vibecoder: invalid Rust pin in container/tools.json" >&2
  exit 1
fi
mkdir -p "$bin"
stage=$(mktemp -d "$bin/.vibecoder-build.XXXXXX")
trap 'rm -r "$stage"' EXIT
# Accept the pinned standalone distribution as well as a rustup-selected pin.
if [[ "$(rustc --version | awk '{print $2}')" != "$rust" ]] ||
   [[ "$(cargo --version | awk '{print $2}')" != "$rust" ]]; then
  echo "vibecoder: select Rust $rust (rustc and Cargo) and a C linker before starting this host" >&2
  exit 1
fi
if ! cargo build --release --locked --manifest-path "$manifest" --target-dir "$stage/target" </dev/null >&2; then
  echo "vibecoder: build failed; install Rust $rust and a C linker, then retry (previous executable preserved)" >&2
  exit 1
fi
candidate="$stage/target/release/vibecoder"
if ! reported=$("$candidate" --version) || [[ "$reported" != "vibecoder $version" ]]; then
  echo "vibecoder: built executable did not report vibecoder $version (previous executable preserved)" >&2
  exit 1
fi
# A directory destination would make mv move *into* it instead of replacing it.
if [[ -d "$installed" ]]; then
  echo "vibecoder: installation failed: destination is a directory: $installed (previous state preserved)" >&2
  exit 1
fi
if ! mv -f "$candidate" "$installed"; then
  echo "vibecoder: installation failed at $installed (previous executable preserved)" >&2
  exit 1
fi
printf '%s\n' "$installed"
