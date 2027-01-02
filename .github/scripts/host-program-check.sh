#!/bin/bash
# Run setup's host build bootstrap on a CI runner and check its result
# (Issue #6445). `.github/workflows/host-program.yml` runs this on Linux, macOS
# and Windows, where Bash is Git Bash and the bootstrap is setup.ps1 in Windows
# PowerShell 5.1, the one every Windows host has.
#
#   host-program-check.sh install   the bootstrap installs the program at the
#                                   version in container/vibecoder/Cargo.toml
#   host-program-check.sh missing   with Rust and the C linker hidden, the
#                                   bootstrap exits 1, names both and installs
#                                   nothing
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
program="$scratch/state/bin/vibecoder"
export VIBE_STATE_DIR="$scratch/state"
bootstrap=(./setup.sh --bootstrap)
windows=false
if [[ "${OS:-}" == "Windows_NT" ]]; then
  windows=true
  program="$program.exe"
  VIBE_STATE_DIR="$(cygpath -m "$VIBE_STATE_DIR")"
  # By full path, so it still starts when PATH is replaced below.
  bootstrap=("$(type -P powershell)" -NoProfile -NonInteractive
    -ExecutionPolicy Bypass -File ./setup.ps1 -Bootstrap)
fi

fail() {
  echo "host-program-check: $*" >&2
  exit 1
}

check_install() {
  local expected actual
  expected="$(sed -n 's/^version = "\(.*\)"$/\1/p' <(tr -d '\r' <container/vibecoder/Cargo.toml))"
  [[ -n "$expected" ]] || fail "no version in container/vibecoder/Cargo.toml"
  "${bootstrap[@]}" </dev/null
  actual="$("$program" --version | tr -d '\r')"
  [[ "$actual" == "vibecoder $expected" ]] ||
    fail "installed \"$actual\", expected \"vibecoder $expected\""
  echo "installed $actual"
}

# A search path holding Python and what setup itself needs, and no build tool.
hidden_path() {
  local python tool found
  # shellcheck source=infra/host/find-python.sh
  source infra/host/find-python.sh
  python="$(find_vibecoder_python)" || fail "no Python 3.11 or newer on this runner"
  if [[ "$windows" == "true" ]]; then
    found="$(cygpath -u "$SYSTEMROOT")"
    printf '%s:%s\n' "$(dirname "$python")" "$found/System32"
    return 0
  fi
  mkdir "$scratch/tools"
  ln -s "$python" "$scratch/tools/python3"
  for tool in bash cat chmod dirname ln mkdir rm uname; do
    found="$(type -P "$tool")" || fail "no $tool on this runner"
    ln -s "$found" "$scratch/tools/$tool"
  done
  printf '%s\n' "$scratch/tools"
}

check_missing() {
  local path tool found status=0
  path="$(hidden_path)"
  for tool in rustc cargo rustup cc gcc clang; do
    if found="$(PATH="$path" type -P "$tool")"; then
      fail "$tool is not hidden: $found"
    fi
  done
  # CARGO_HOME: the bootstrap also looks in Cargo's own directory.
  # ProgramFiles(x86): Rust finds the MSVC linker there, not on PATH.
  env PATH="$path" CARGO_HOME="$scratch/no-cargo" \
    "ProgramFiles(x86)=$scratch/no-programs" \
    "${bootstrap[@]}" </dev/null >"$scratch/output" 2>&1 || status=$?
  cat "$scratch/output"
  [[ "$status" -eq 1 ]] || fail "the bootstrap exited $status, expected 1"
  grep -qE '^Rust: Rust [0-9.]+ is not installed' "$scratch/output" ||
    fail "the bootstrap did not name Rust as missing"
  grep -qE '^C linker: (no C linker is|the Visual Studio C\+\+ build tools are not) installed' "$scratch/output" ||
    fail "the bootstrap did not name the C linker as missing"
  [[ ! -e "$program" ]] || fail "the bootstrap installed a program"
  echo "stopped with exit 1, naming Rust and the C linker"
}

case "${1:-}" in
  install) check_install ;;
  missing) check_missing ;;
  *) fail "usage: host-program-check.sh install|missing" ;;
esac
