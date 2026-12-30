#!/usr/bin/env bash
set -euo pipefail
# shellcheck source=/dev/null
source "$(dirname "${BASH_SOURCE[0]}")/ensure-ubuntu-security-floors.sh"

# Test with real Debian version ordering and a simulated APT/dpkg inventory.
# No network, sudo, package changes, or credentials are used.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
dpkg-query() {
    [[ "$scenario" != query_failure ]] || return 1
    [[ "$scenario" != recheck_query_failure || ! -f "$tmp/installed" ]] || return 1
    cat "$tmp/inventory"
}
dpkg() {
    [[ "$scenario" != comparison_failure ]] || return 2
    command dpkg "$@"
}
sudo() {
    printf '%s\n' "$*" >> "$tmp/calls"
    [[ "$scenario" != apt_failure ]] || return 1
    [[ "$scenario" != install_failure || "$*" != *" install "* ]] || return 1
    if [[ "$*" == *" install "* && "$scenario" != still_stale ]]; then
        cp "$tmp/patched" "$tmp/inventory"
        : > "$tmp/installed"
    fi
}
assert_success() {
    if ! ensure_ubuntu_security_floors "$1" "$2"; then
        echo "Unexpected guard failure: $scenario" >&2
        exit 1
    fi
}
assert_failure() {
    if ensure_ubuntu_security_floors "$1" "$2"; then
        echo "Unexpected guard success: $scenario" >&2
        exit 1
    fi
}
fixture() {
    printf 'ii \tlibc6:amd64\tglibc\t%s\nii \t%s:amd64\topenssl\t%s\nii \tcurl\tcurl\t%s\n' "$1" "${4:-libssl3t64}" "$2" "$3"
}
fixture 2.39-0ubuntu8.13 3.0.13-0ubuntu3.18 8.5.0-2ubuntu10.18 > "$tmp/patched"
scenario=patched
cp "$tmp/patched" "$tmp/inventory"
: > "$tmp/calls"
assert_success ubuntu 24.04
[[ ! -s "$tmp/calls" ]]

scenario=stale
fixture 2.39-0ubuntu8.12 3.0.13-0ubuntu3.18 8.5.0-2ubuntu10.16 > "$tmp/inventory"
: > "$tmp/calls"
assert_success ubuntu 24.04
[[ "$(wc -l < "$tmp/calls")" -eq 2 ]]
grep -Fx 'env DEBIAN_FRONTEND=noninteractive apt-get -y --only-upgrade --no-install-recommends --no-remove install libc6:amd64 curl' "$tmp/calls"

for scenario in still_stale apt_failure install_failure recheck_query_failure; do
    rm -f "$tmp/installed"
    fixture 2.39-0ubuntu8.12 3.0.13-0ubuntu3.18 8.5.0-2ubuntu10.18 > "$tmp/inventory"
    : > "$tmp/calls"
    assert_failure ubuntu 24.04
done
scenario=query_failure
assert_failure ubuntu 24.04
scenario=comparison_failure
cp "$tmp/patched" "$tmp/inventory"
assert_failure ubuntu 24.04

scenario=unsupported
: > "$tmp/calls"
assert_failure debian 12
assert_failure ubuntu 20.04
[[ ! -s "$tmp/calls" ]]

scenario=empty_inventory
: > "$tmp/inventory"
assert_failure ubuntu 24.04

scenario=next_release
fixture 2.43-2ubuntu2.8 3.5.5-1ubuntu3.8 8.18.0-1ubuntu2.10 > "$tmp/inventory"
printf 'ii \tlibdbus-1-3\tdbus\t1.16.2-2ubuntu4.1\n' >> "$tmp/inventory"
: > "$tmp/calls"
assert_success ubuntu 26.04
[[ ! -s "$tmp/calls" ]]

scenario=optional_python_and_dbus
cp "$tmp/patched" "$tmp/inventory"
printf 'ii \tlibpython3.12\tpython3.12\t3.12.3-1ubuntu0.17\nii \tlibdbus-1-3\tdbus\t1.14.10-4ubuntu4.1\n' >> "$tmp/inventory"
printf 'ii \tlibpython3.12\tpython3.12\t3.12.3-1ubuntu0.18\nii \tlibdbus-1-3\tdbus\t1.14.10-4ubuntu4.2\n' >> "$tmp/patched"
: > "$tmp/calls"
assert_success ubuntu 24.04
grep -Fx 'env DEBIAN_FRONTEND=noninteractive apt-get -y --only-upgrade --no-install-recommends --no-remove install libpython3.12 libdbus-1-3' "$tmp/calls"

scenario=source_group_and_multiarch
cp "$tmp/patched" "$tmp/inventory"
printf 'ii \tlibssl-dev:amd64\topenssl\t3.0.13-0ubuntu3.9\nii \tlibssl3t64:i386\topenssl\t3.0.13-0ubuntu3.18~24.04.1\n' >> "$tmp/inventory"
printf 'ii \tlibssl-dev:amd64\topenssl\t3.0.13-0ubuntu3.18\nii \tlibssl3t64:i386\topenssl\t3.0.13-0ubuntu3.18\n' >> "$tmp/patched"
: > "$tmp/calls"
assert_success ubuntu 24.04
grep -Fx 'env DEBIAN_FRONTEND=noninteractive apt-get -y --only-upgrade --no-install-recommends --no-remove install libssl-dev:amd64 libssl3t64:i386' "$tmp/calls"

scenario=epochs_and_binary_rebuilds
fixture 2.39-0ubuntu8.13+b1 1:3.0.13-0ubuntu3.18 8.5.0-2ubuntu10.18 > "$tmp/inventory"
: > "$tmp/calls"
assert_success ubuntu 24.04
[[ ! -s "$tmp/calls" ]]

# Each release must upgrade the newly fixed source groups, including optional
# sudo-ldap and architecture-qualified libcurl packages, without installing more.
while read -r release sudo_floor curl_floor glibc_floor ssl_floor curl_binary ssl_binary; do
    scenario="advisory_${release}"
    fixture "$glibc_floor" "$ssl_floor" "$curl_floor" "$ssl_binary" > "$tmp/patched"
    printf 'ii \tsudo\tsudo\t%s\nii \tsudo-ldap\tsudo\t%s\nii \t%s:i386\tcurl\t%s\n' \
        "$sudo_floor" "$sudo_floor" "$curl_binary" "$curl_floor" >> "$tmp/patched"
    cp "$tmp/patched" "$tmp/inventory"
    : > "$tmp/calls"
    assert_success ubuntu "$release"
    [[ ! -s "$tmp/calls" ]]

    # A tilde sorts before the fixed revision; .9/.10 lexical ordering is also
    # exercised by the existing OpenSSL fixture above using real dpkg.
    fixture "$glibc_floor" "$ssl_floor" "$curl_floor~1" "$ssl_binary" > "$tmp/inventory"
    printf 'ii \tsudo\tsudo\t%s~1\nii \tsudo-ldap\tsudo\t%s~1\nii \t%s:i386\tcurl\t%s~1\n' \
        "$sudo_floor" "$sudo_floor" "$curl_binary" "$curl_floor" >> "$tmp/inventory"
    : > "$tmp/calls"
    assert_success ubuntu "$release"
    [[ "$(wc -l < "$tmp/calls")" -eq 2 ]]
    grep -Fx 'apt-get -o Acquire::Retries=3 -o APT::Update::Error-Mode=any update' "$tmp/calls"
    grep -Fx "env DEBIAN_FRONTEND=noninteractive apt-get -y --only-upgrade --no-install-recommends --no-remove install curl sudo sudo-ldap $curl_binary:i386" "$tmp/calls"

    fixture "$glibc_floor~1" "$ssl_floor~1" "$curl_floor" "$ssl_binary" > "$tmp/inventory"
    : > "$tmp/calls"
    assert_success ubuntu "$release"
    [[ "$(wc -l < "$tmp/calls")" -eq 2 ]]
    grep -Fx "env DEBIAN_FRONTEND=noninteractive apt-get -y --only-upgrade --no-install-recommends --no-remove install libc6:amd64 $ssl_binary:amd64" "$tmp/calls"

    fixture "$glibc_floor+b1" "$ssl_floor+b1" "1:$curl_floor" "$ssl_binary" > "$tmp/inventory"
    printf 'ii \tsudo\tsudo\t%s+b1\n' "$sudo_floor" >> "$tmp/inventory"
    : > "$tmp/calls"
    assert_success ubuntu "$release"
    [[ ! -s "$tmp/calls" ]]

    # Only glibc is mandatory; absent optional groups and removed packages
    # must never cause an installation.
    printf 'ii \tlibc6:amd64\tglibc\t%s\nrc \tsudo-ldap\tsudo\t0\n' "$glibc_floor" > "$tmp/inventory"
    : > "$tmp/calls"
    assert_success ubuntu "$release"
    [[ ! -s "$tmp/calls" ]]
done <<'RELEASES'
24.04 1.9.15p5-3ubuntu5.24.04.6 8.5.0-2ubuntu10.18 2.39-0ubuntu8.13 3.0.13-0ubuntu3.18 libcurl4t64 libssl3t64
22.04 1.9.9-1ubuntu2.9 7.81.0-1ubuntu1.33 2.35-0ubuntu3.19 3.0.2-0ubuntu1.31 libcurl4 libssl3
26.04 1.9.17p2-1ubuntu3.4 8.18.0-1ubuntu2.9 2.43-2ubuntu2.8 3.5.5-1ubuntu3.8 libcurl4t64 libssl3t64
RELEASES

echo "Ubuntu package floor regression checks passed"
