#!/usr/bin/env bash
# uv toolchain installation fragment (Deno migration, phase 0).
#
# The migration plan moves the fleet's small scripts off Deno and bash onto
# Python, run with uv, so the worker image carries a pinned uv and uvx that
# those scripts can rely on. Like every other toolchain it is installed when
# the image is built, never fetched at run time inside a container.
#
# Pins live in container/tools.json, read here with jq rather than restated.
# ${CURL_RETRY} is the build's shared retry policy, inherited from the
# Containerfile ARG (Issue #1014); it must word-split, hence the deliberate
# lack of quotes.
#
# Source: uv's official release wheel on PyPI, fetched by its
# files.pythonhosted.org URL and checksum-verified before it is unpacked. The
# wheel is a zip carrying two native binaries under
# uv-<version>.data/scripts/; only those two are unpacked and installed
# straight onto the PATH, so nothing is installed with pip and the system
# interpreter stays untouched. uvx finds uv beside itself, so both go to the
# same directory. The wheel's platform tag is upstream's choice per
# architecture: a bump whose tag changed 404s the fetch rather than installing
# bytes the manifest never pinned.
#
# UV_TOOLCHAIN_BIN_DIR overrides the install directory for the tests only.
#
# Fails loud: an unknown architecture, a missing pin, a failed download, a
# checksum mismatch, a wheel without both binaries, or a binary that reports
# the wrong version aborts the build.
#
# Australian English spelling throughout (behaviour, organisation).

set -euo pipefail

TOOLCHAIN_ID="uv"
MANIFEST="${TOOLCHAIN_MANIFEST:-/tmp/tools.json}"
PACKAGES="https://files.pythonhosted.org/packages"
BIN_DIR="${UV_TOOLCHAIN_BIN_DIR:-/usr/local/bin}"

if [[ ! -f "${MANIFEST}" ]]; then
    echo "[${TOOLCHAIN_ID}] Manifest ${MANIFEST} is missing — cannot resolve the pinned version" >&2
    exit 1
fi

# jq -er exits non-zero on an absent or null field but says nothing useful, so
# a dropped pin would abort the build with a bare exit code. Name what is
# missing instead.
manifest_field() {
    local filter="$1" description="$2" value
    if ! value="$(jq -er --arg id "${TOOLCHAIN_ID}" \
        --arg arch "${manifest_arch:-}" "${filter}" "${MANIFEST}")"; then
        echo "[${TOOLCHAIN_ID}] ${description} is missing from ${MANIFEST}" >&2
        exit 1
    fi
    printf '%s\n' "${value}"
}

# shellcheck disable=SC2016  # jq filter literal; $id is a jq variable.
version="$(manifest_field \
    '.toolchains[] | select(.id == $id) | .version' "the version pin")"

arch="$(uname -m)"
case "${arch}" in
    x86_64)
        manifest_arch="amd64"
        platform_tag="manylinux2014_x86_64.manylinux_2_17_x86_64"
        ;;
    aarch64)
        manifest_arch="arm64"
        platform_tag="manylinux2014_aarch64.manylinux_2_17_aarch64.musllinux_1_1_aarch64"
        ;;
    *)
        echo "[${TOOLCHAIN_ID}] Unsupported build architecture: ${arch}" >&2
        exit 1
        ;;
esac

# shellcheck disable=SC2016  # jq filter literal; $id/$arch are jq variables.
checksum="$(manifest_field \
    '.toolchains[] | select(.id == $id) | .sha256[$arch]' \
    "the sha256 pin for ${manifest_arch}")"

echo "[${TOOLCHAIN_ID}] Installing ${version} for ${manifest_arch}"

workdir="$(mktemp -d)"
trap 'rm -rf "${workdir}"' EXIT

name="uv-${version}-py3-none-${platform_tag}.whl"
wheel="${workdir}/${name}"
# shellcheck disable=SC2086  # CURL_RETRY is a flag list that must word-split.
curl -fsSL ${CURL_RETRY} -o "${wheel}" "${PACKAGES}/py3/u/uv/${name}"
echo "${checksum}  ${wheel}" | sha256sum -c -

# Unpack only the two binaries. unzip exits non-zero when a named member is
# absent, which is reported as a layout change rather than unzip's own words.
scripts="uv-${version}.data/scripts"
if ! unzip -q "${wheel}" "${scripts}/uv" "${scripts}/uvx" -d "${workdir}/wheel"; then
    echo "[${TOOLCHAIN_ID}] Wheel does not carry ${scripts}/uv and uvx" >&2
    exit 1
fi
install -d "${BIN_DIR}"
for command in uv uvx; do
    install -m 0755 "${workdir}/wheel/${scripts}/${command}" "${BIN_DIR}/${command}"
done

# Prove the installed binary runs in this image rather than assuming it does.
installed="$("${BIN_DIR}/uv" --version < /dev/null)"
case "${installed}" in
    *"${version}"*) ;;
    *)
        echo "[${TOOLCHAIN_ID}] Installed binary reports \"${installed}\", expected ${version}" >&2
        exit 1
        ;;
esac

echo "[${TOOLCHAIN_ID}] Installed uv ${version}"
