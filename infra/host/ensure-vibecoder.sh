#!/bin/bash
# Host installation decisions live in the Python bootstrap helper.
set -euo pipefail

base=${1:?usage: ensure-vibecoder.sh checkout bin-directory}
bin=${2:?usage: ensure-vibecoder.sh checkout bin-directory}
# rustup's default location is not on a cron, launchd or systemd PATH; append it
# so the caller's PATH still wins (PR #6321 review).
cargo_home=${CARGO_HOME:-${HOME:+${HOME}/.cargo}}
if [[ -n "${cargo_home}" ]]; then
  export PATH="${PATH:+${PATH}:}${cargo_home}/bin"
fi
python=${3:-python3}
if ! command -v "$python" >/dev/null 2>&1; then
  echo 'vibecoder: install Python 3.11 or newer (previous executable preserved)' >&2
  exit 1
fi
exec "$python" -I -B "${BASH_SOURCE[0]%/*}/ensure_vibecoder.py" "$base" "$bin" </dev/null
