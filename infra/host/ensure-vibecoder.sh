#!/bin/bash
# Host installation decisions live in the shared TypeScript helper.
set -euo pipefail

base=${1:?usage: ensure-vibecoder.sh checkout bin-directory}
bin=${2:?usage: ensure-vibecoder.sh checkout bin-directory}
helper="$(cd -- "${BASH_SOURCE[0]%/*}/../../worker/deno" && pwd)"
exec "${3:-deno}" run --frozen --config "$helper/deno.json" --allow-read --allow-write --allow-run --allow-env "$helper/host_vibecoder_install.ts" "$base" "$bin" </dev/null
