#!/bin/bash
# Host installation decisions live in the shared TypeScript helper.
set -euo pipefail

base=${1:?usage: ensure-vibecoder.sh checkout bin-directory}
bin=${2:?usage: ensure-vibecoder.sh checkout bin-directory}
# rustup's default location is not on a cron, launchd or systemd PATH; append it
# so the caller's PATH still wins (PR #6321 review).
cargo_home=${CARGO_HOME:-${HOME:+${HOME}/.cargo}}
if [[ -n "${cargo_home}" ]]; then
  export PATH="${PATH:+${PATH}:}${cargo_home}/bin"
fi
helper="$(cd -- "${BASH_SOURCE[0]%/*}/../../worker/deno" && pwd)"
exec "${3:-deno}" run --frozen --config "$helper/deno.json" --allow-read --allow-write --allow-run --allow-env "$helper/host_vibecoder_install.ts" "$base" "$bin" </dev/null
