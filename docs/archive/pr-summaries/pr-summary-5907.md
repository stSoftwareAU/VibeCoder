# PR Summary — Issue #5907: upgrade Deno to 2.9.9

## Summary

Deno 2.9.9 (published 2026-12-09, past the 24-hour quarantine window) ships
the large checker change — `deno check` type-checks with the native tsc
(typescript@6.0.3) by default and downloads a pinned native compiler — so this
upgrade bumps every pin and then verifies the full gate under 2.9.9, not just
the version strings:

- `.deno-version` → `2.9.9`.
- `infra/host/install-deno.sh` → `DENO_VERSION=2.9.9` with the release's
  official per-arch zip checksums (`deno-<arch>-unknown-linux-gnu.zip.sha256sum`
  from the v2.9.9 release assets).
- `container/tools.json` and `container/Containerfile` → the
  `docker.io/denoland/deno:bin-2.9.9` image with its OCI index digest
  `sha256:74bca2de49326b26819757c96ba4f88a1dc38e4e63e02793a34891a5f5e704b9`
  (resolved from the registry).
- `.oss-scanner/Dockerfile` → `denoland/deno:debian-2.9.9`.
- `docs/audits/dependency-inventory.md` → the Deno rows match the new pins
  (the supply-chain gate fails the tree otherwise).
- `worker/deno/tests/milestone_gate_output_tail_5637_test.ts` — the comment
  recording which Deno printed the pinned output shapes now says 2.9.9; the
  tests themselves still pass against the 2.9.9 shapes.

No lockfile change: `deno.lock` stays at format v5 and all resolved
dependencies are unchanged.

## Spec

### Intent and Rationale

The repo pins Deno in five places and a consistency suite
(`host_install_scripts_test.ts`) fails when the host installer and the
container image drift. 2.9.9's native-tsc default is the first release where a
plain version bump could change what `deno task check` reports, so the gate
must be run under the new version before the pins move.

### Essential Design Decisions

- Every pin moves together in one commit; the checksums and the image digest
  are the ones upstream published, never computed from a local download.
- `dl.deno.land` is already on the egress allowlist
  (`worker/deno/lib/egress_allowlist.ts`), so the native compiler download
  works inside agent containers; no allowlist change.
- The host's Deno binary upgrade is left to the existing bootstrap prelude
  (`deno upgrade <version>` on the pinned path bypasses the release-age gate by
  design); this PR only moves the pins.

### Undiscoverable Facts

- The host bootstrap upgraded the GRQ-23 Deno to 2.9.9 as soon as
  `.deno-version` moved, so the local verification below ran under the real
  2.9.9 binary.
- While verifying under 2.9.9, a pre-existing settle race in the credential
  tests (#5885's work) became reproducible; it was diagnosed and fixed
  separately (#5910, via #5908), and this branch merges that fix with `main`.

## Evidence

Version pins and inventory; no runtime code changes.

## Acceptance Criteria

<!-- vibe-spec-review inputs="diff+issue-body" -->

- **met** — Every Deno pin moves to 2.9.9: `.deno-version`,
  `infra/host/install-deno.sh` (with the release's official per-arch zip
  checksums), `container/tools.json` and `container/Containerfile` (with the
  new image digest), the oss-scanner image, and the dependency inventory —
  evidence: the diff; `worker/deno/tests/host_install_scripts_test.ts` and
  `worker/deno/tests/container_manifest_test.ts` — reviewer: met
- **met** — `deno task check` (native tsc), `deno fmt --check`, `deno lint`
  and the version-consistency suites
  (`host_install_scripts_test.ts`, `container_manifest_test.ts`,
  `supply_chain_gate_test.ts`, `check:manifests`) pass under 2.9.9 —
  evidence: `deno task check` exit 0 under the 2.9.9 binary;
  `check:manifests` 852 passed; the consistency suites 264 passed on the
  merged branch — reviewer: met
- **met** — Targeted unit tests pass under 2.9.9; CI runs the wide suites —
  evidence: a 315-test unit slice passed under 2.9.9 before the main merge,
  and the credential suites pass on the merged branch — reviewer: met

## Standards Review

<!-- vibe-standards-review inputs="diff+CODING-STANDARDS.md" -->

- **clean** — no workflow files touched; no test-only members; the checksum
  and digest values are copied from the upstream release and registry, not
  computed locally; Australian English; single-purpose commit. Review-enforced
  rules checked: drift-test scoping and live values, no re-implemented
  helpers, edited expectations still failing without their rule (the
  consistency suites fail on the old pins).

## Test Plan

- `deno task check` exit 0 under Deno 2.9.9 (the native-tsc default), on the
  branch merged with `main`.
- `deno task check:manifests`: 852 passed.
- `deno task test:unit` over the version-consistency suites
  (`host_install_scripts_test.ts`, `container_manifest_test.ts`,
  `supply_chain_gate_test.ts`, `milestone_gate_output_tail_5637_test.ts`) and
  the credential suites: 264 passed, 0 failed.
- `deno fmt --check` and `deno lint` clean.
- CI runs the wide unit and integration suites and the PR-summary gates.
