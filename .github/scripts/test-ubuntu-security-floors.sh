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
    printf 'ii \tlibc6:amd64\tglibc\t%s\nii \tlibssl3t64:amd64\topenssl\t%s\nii \tcurl\tcurl\t%s\n' "$1" "$2" "$3"
}
fixture 2.39-0ubuntu8.13 3.0.13-0ubuntu3.18 8.5.0-2ubuntu10.17 > "$tmp/patched"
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
    fixture 2.39-0ubuntu8.12 3.0.13-0ubuntu3.18 8.5.0-2ubuntu10.17 > "$tmp/inventory"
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
assert_failure ubuntu 22.04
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
fixture 2.39-0ubuntu8.13+b1 1:3.0.13-0ubuntu3.18 8.5.0-2ubuntu10.17 > "$tmp/inventory"
: > "$tmp/calls"
assert_success ubuntu 24.04
[[ ! -s "$tmp/calls" ]]

echo "Ubuntu package floor regression checks passed"
