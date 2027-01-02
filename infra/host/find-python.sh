# shellcheck shell=bash
# Python discovery shared by ensure-vibecoder.sh and setup.sh. Sourced.

# Print the first Python 3.11 or newer on PATH, or return 1.
find_vibecoder_python() {
  local candidate
  # cron and launchd put an older system Python first, so take the first one new enough.
  while IFS= read -r candidate; do
    if "$candidate" -I -B -c 'import tomllib' </dev/null >/dev/null 2>&1; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done < <(type -aP python3 python3.14 python3.13 python3.12 python3.11)
  return 1
}
