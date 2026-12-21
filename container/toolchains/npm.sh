#!/usr/bin/env bash
# One installer for the image and CI's independently pinned npm (Issue #6017).
set -euo pipefail

MANIFEST="${TOOLCHAIN_MANIFEST:-/tmp/tools.json}"
version="$(jq -er '.toolchains[] | select(.id == "npm") | .version' "${MANIFEST}")"
if ! checksum="$(jq -er '.toolchains[] | select(.id == "npm") | .sha256.noarch' "${MANIFEST}")"; then
    echo "[npm] npm noarch checksum is missing from ${MANIFEST}" >&2
    exit 1
fi

workdir="$(mktemp -d)"
trap 'rm -rf "${workdir}"' EXIT
archive="${workdir}/npm-${version}.tgz"
# shellcheck disable=SC2086  # CURL_RETRY is the build's shared flag list.
curl -fsSL ${CURL_RETRY} -o "${archive}" \
    "https://registry.npmjs.org/npm/-/npm-${version}.tgz"
echo "${checksum}  ${archive}" | sha256sum -c -
npm install -g --ignore-scripts "${archive}"
# CI may install into a different prefix from the bootstrap npm.
hash -r
actual="$(npm --version < /dev/null)"
if [[ "${actual}" != "${version}" ]]; then
    echo "[npm] npm on PATH reports ${actual}, expected ${version}" >&2
    exit 1
fi
echo "[npm] Installed ${actual}"
