#!/bin/bash
# Host installation decisions live in the Python bootstrap helper.
set -euo pipefail

# A launcher from before Issue #6238's Deno-free installer passes Deno's path as an ignored third argument; remove once no host runs one.
base=${1:?usage: ensure-vibecoder.sh checkout bin-directory}
bin=${2:?usage: ensure-vibecoder.sh checkout bin-directory}
# rustup's default location is not on a cron, launchd or systemd PATH; append it
# so the caller's PATH still wins (PR #6321 review).
cargo_home=${CARGO_HOME:-${HOME:+${HOME}/.cargo}}
if [[ -n "${cargo_home}" ]]; then
  export PATH="${PATH:+${PATH}:}${cargo_home}/bin"
fi
python=
# cron and launchd put an older system Python first, so take the first one new enough.
while IFS= read -r candidate; do
  if "$candidate" -I -B -c 'import tomllib' </dev/null >/dev/null 2>&1; then
    python=$candidate
    break
  fi
done < <(type -aP python3 python3.14 python3.13 python3.12 python3.11)
if [[ -z "$python" ]]; then
  echo 'vibecoder: install Python 3.11 or newer (previous executable preserved)' >&2
  exit 1
fi
exec "$python" -I -B "${BASH_SOURCE[0]%/*}/ensure_vibecoder.py" "$base" "$bin" </dev/null
