#!/usr/bin/env bash
# Exercise the installed CLI's grammar loading and source retrieval (Issue #6017).
set -euo pipefail

expected="${1:?pass the pinned Graft version}"
export DO_NOT_TRACK=1
reported="$(graft --version < /dev/null)"
if [[ "${reported}" != "${expected}" ]]; then
    echo "graft reports ${reported}, expected ${expected}" >&2
    exit 1
fi

probe="$(mktemp -d)"
trap 'rm -rf "${probe}"' EXIT
git init -q "${probe}"
printf '%s\n' 'export function greeting(name: string) { return name; }' > "${probe}/greeting.ts"
(
    cd "${probe}"
    graft --dir "${probe}/.git/graft" build --no-gitignore --no-ignore < /dev/null
    graft --dir "${probe}/.git/graft" ask --source greeting > "${probe}/bundle.txt" < /dev/null
)
if ! grep -qF 'export function greeting(name: string) { return name; }' "${probe}/bundle.txt"; then
    echo "Graft did not retrieve the probe source" >&2
    exit 1
fi
