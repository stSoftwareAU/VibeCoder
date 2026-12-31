#!/usr/bin/env bash
#
# opentofu.sh — install the pinned OpenTofu release binary (`tofu`)
#
# One of the fetch-verify-extract toolchain fragments run by
# container/install-toolchains.sh. OpenTofu plans, tests and applies the
# infrastructure-as-code a repository keeps in `.tf`/`.tofu` files.
#
# Pins live in container/tools.json, read here with jq rather than restated:
# the version, and one checksum per build architecture. Upstream publishes the
# Linux tarballs under the manifest's own architecture names (amd64, arm64).
# The archive is verified with `sha256sum -c` before anything is extracted.
#
# CURL_RETRY is exported by the Containerfile, so a dropped connection resumes
# instead of failing the image build; it is empty when a fragment is run by
# hand.
#
# Fails loud (Issue #3234): an unsupported architecture, a manifest missing the
# version or a checksum, a checksum mismatch, or a binary that will not report
# the pinned version all stop the image build.
#
# Australian English spelling throughout (behaviour, organisation).

set -euo pipefail

TOOLCHAIN_ID="opentofu"
MANIFEST="${TOOLCHAIN_MANIFEST:-/tmp/tools.json}"
RELEASES="https://github.com/opentofu/opentofu/releases/download"

if [[ ! -f "${MANIFEST}" ]]; then
    echo "[${TOOLCHAIN_ID}] Manifest ${MANIFEST} is missing — cannot resolve the pinned version" >&2
    exit 1
fi

version="$(jq -er --arg id "${TOOLCHAIN_ID}" \
    '.toolchains[] | select(.id == $id) | .version' "${MANIFEST}")"

arch="$(uname -m)"
case "${arch}" in
    x86_64) manifest_arch="amd64" ;;
    aarch64) manifest_arch="arm64" ;;
    *)
        echo "[${TOOLCHAIN_ID}] Unsupported build architecture: ${arch}" >&2
        exit 1
        ;;
esac

checksum="$(jq -er --arg id "${TOOLCHAIN_ID}" --arg arch "${manifest_arch}" \
    '.toolchains[] | select(.id == $id) | .sha256[$arch]' "${MANIFEST}")"

echo "[${TOOLCHAIN_ID}] Installing ${version} for ${manifest_arch}"

workdir="$(mktemp -d)"
trap 'rm -rf "${workdir}"' EXIT

archive="${workdir}/opentofu.tar.gz"

# shellcheck disable=SC2086  # CURL_RETRY is a flag list that must word-split.
curl -fsSL ${CURL_RETRY} -o "${archive}" \
    "${RELEASES}/v${version}/tofu_${version}_linux_${manifest_arch}.tar.gz"
echo "${checksum}  ${archive}" | sha256sum -c -

# The archive also carries a licence, readme and changelog at its root; only
# the binary is taken.
tar -xzf "${archive}" -C "${workdir}" tofu
install -m 0755 "${workdir}/tofu" /usr/local/bin/tofu

# Prove the installed binary runs in this image rather than assuming it does.
installed="$(tofu version < /dev/null)"
case "${installed}" in
    *"v${version}"*) ;;
    *)
        echo "[${TOOLCHAIN_ID}] Installed binary reports \"${installed}\", expected v${version}" >&2
        exit 1
        ;;
esac

echo "[${TOOLCHAIN_ID}] Installed OpenTofu ${version}"
