#!/bin/bash
# Host installation decisions live in the Python bootstrap helper.
set -euo pipefail

# A launcher from before Issue #6238's Deno-free installer passes Deno's path as an ignored third argument; remove once no host runs one.
base=${1:?usage: ensure-vibecoder.sh checkout bin-directory}
bin=${2:?usage: ensure-vibecoder.sh checkout bin-directory}
# shellcheck source=infra/host/find-python.sh
source "${BASH_SOURCE[0]%/*}/find-python.sh"
if ! python=$(find_vibecoder_python); then
  echo 'vibecoder: install Python 3.11 or newer (previous executable preserved)' >&2
  exit 1
fi
exec "$python" -I -B "${BASH_SOURCE[0]%/*}/ensure_vibecoder.py" "$base" "$bin" </dev/null
