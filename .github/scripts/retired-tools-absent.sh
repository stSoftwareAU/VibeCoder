#!/usr/bin/env bash
# Prove retired tools are absent from the built image (Issue #6067).
#
# Host mode:     retired-tools-absent.sh <image> <name>...
# In-image mode: retired-tools-absent.sh --in-image <name>...
#                searches ${RETIRED_TOOLS_ROOT:-/} for each name.
set -euo pipefail

name_pattern='^[a-z0-9][a-z0-9-]*$'

usage() {
  echo "usage: retired-tools-absent.sh <image> <name>..." >&2
  echo "       retired-tools-absent.sh --in-image <name>..." >&2
}

# Search the image for any file, directory or symlink named <name> or <name>-*.
in_image() {
  if [[ $# -eq 0 ]]; then
    usage
    exit 2
  fi
  local name
  for name in "$@"; do
    if [[ ! "${name}" =~ $name_pattern ]]; then
      echo "refused: retired tool name '${name}' must match ${name_pattern}" >&2
      exit 2
    fi
  done

  local root="${RETIRED_TOOLS_ROOT:-/}"
  local prefix="${root%/}"
  local hit listing status found=0
  for name in "$@"; do
    status=0
    listing=$(find "${root}" \
      \( -path "${prefix}/proc" -o -path "${prefix}/sys" -o -path "${prefix}/dev" -o -path "${prefix}/checks" \) -prune \
      -o \( -iname "${name}" -o -iname "${name}-*" \) -print) || status=$?
    # A search that did not finish proves nothing, so never report it absent.
    if (( status != 0 )); then
      printf 'FAILED: retired-tools search of %s did not complete (find exit %d)\n' "${root}" "${status}" >&2
      exit 1
    fi
    if [[ -n "${listing}" ]]; then
      while IFS= read -r hit; do
        printf 'FAILED: retired tool %s is present: %s\n' "${name}" "${hit}" >&2
        found=1
      done <<< "${listing}"
    fi
  done
  if (( found )); then
    exit 1
  fi
  for name in "$@"; do
    echo "retired tool ${name} is absent"
  done
  exit 0
}

if [[ "${1:-}" == "--in-image" ]]; then
  shift
  in_image "$@"
fi

if [[ $# -lt 2 ]]; then
  usage
  exit 2
fi

image="$1"
shift
script_dir=$(cd "$(dirname "$0")" && pwd)
docker image inspect --format 'Retired-tools candidate: {{.Id}} ({{.Os}}/{{.Architecture}})' "${image}"
# --user root: the image's default user, vibe, cannot read every directory searched; the mount is read-only and there is no network.
docker run --rm --network none --user root \
  --volume "${script_dir}:/checks:ro" \
  --entrypoint bash "${image}" /checks/retired-tools-absent.sh --in-image "$@" < /dev/null
