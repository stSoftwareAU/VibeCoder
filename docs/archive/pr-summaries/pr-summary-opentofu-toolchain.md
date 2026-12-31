# Add OpenTofu to the container image

## Summary

The image had no OpenTofu, so the worker could not check a repository that keeps
its infrastructure as `.tf` or `.tofu` code. This adds `tofu` 1.13.14 as a
toolchain fragment, the same way `cargo-deny` and `aws-cli` are installed.

`tofu init` needs two hosts the egress allowlist did not have:

- `registry.opentofu.org` answers where a provider or module lives. It serves
  metadata only.
- `release-assets.githubusercontent.com` is where `github.com` redirects a
  release download, and OpenTofu fetches providers from GitHub releases.

No other host is added. A provider or module published somewhere else still
needs `egress_allow_hosts` on that host.

## Spec

### Intent and Rationale

- Repositories written in OpenTofu can be formatted, validated, tested and
  planned inside the container.

### Essential Design Decisions

- `tofu` is not in `REQUIRED_REPO_TOOLCHAIN_COMMANDS`, because no monitored
  repository's gate calls it yet.

### Undiscoverable Facts

- Downloading the release tarballs from `github.com` redirected to
  `release-assets.githubusercontent.com`, not `objects.githubusercontent.com`.

## Evidence

- Both Linux tarballs match the release's own `SHA256SUMS`. The release was
  built on 28 December 2026, past the 24-hour quarantine.
- The fragment ran on amd64 with its install path pointed at a temporary
  directory: it verified the checksum and `tofu` reported 1.13.14. With a wrong
  checksum in the manifest it stopped before extracting anything.
- Not run before raising this: the arm64 binary, the full image build, the Deno
  suites, and a live `tofu init` through the egress proxy.
- Docs updated: `docs/CONTAINER.md`, `docs/CONTAINER-IMAGE.md`,
  `docs/CONTAINMENT.md` and `docs/audits/dependency-inventory.md`.

## Test Plan

- `worker/deno/tests/egress_allowlist_test.ts` expects the two new hosts.
- `worker/deno/tests/toolchain_selfcheck_test.ts` checks the start-up probe
  against what `tofu --version` prints.
- Existing manifest, image-hash and docs-drift tests cover the new fragment.
