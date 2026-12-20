# PR Summary — PR #5992: bake a pinned uv into the worker image

## Summary

Adds uv 0.13.14, with `uvx`, to the worker image as a toolchain fragment. This
is phase 0 of the Deno migration plan, which moves the fleet's small scripts
off Deno and bash onto Python, run with uv. No issue tracks it, so there is no
`Closes` line.

- `container/toolchains/uv.sh` reads the version and the per-architecture
  sha256 from `container/tools.json` with `jq -er`, naming any pin that is
  missing. It refuses an architecture other than `x86_64` or `aarch64` and
  fetches uv's official release wheel from `files.pythonhosted.org` with
  `${CURL_RETRY}`, then checks it with `sha256sum -c -`. It unzips only
  `uv-<version>.data/scripts/uv` and `uvx`, installs both into
  `/usr/local/bin` with `install -m 0755`, and fails the build unless
  `uv --version` reports the pin.
- `container/tools.json` pins `uv` (fragment, commands `uv`/`uvx`,
  `versionCommand`, PyPI source, both digests, `repos`, notes saying why).
- `container/Containerfile` adds `uv` to the small-toolchains
  `install-toolchains.sh` run, not the Rust one.
- `worker/deno/lib/container_image_hash.ts` adds the fragment to
  `CONTAINER_IMAGE_INPUTS`, so the image tag responds to it.
- `docs/audits/dependency-inventory.md` is regenerated with
  `supply-chain-gate --write-inventory` and gains the `uv` row.
- `docs/CONTAINER-IMAGE.md` and `docs/CONTAINER.md` get the id list, a short
  paragraph and a toolchain-table row.

The Rust builder stage that phase 0 also names is left for the first Rust
port. The image already bakes the Rust toolchain through
`container/toolchains/rust.sh`, and VibeCoder has no crate to build yet.

## Spec

### Intent and Rationale

- Tools are installed when the image is built, never at run time inside a
  container, so the migrated Python scripts need uv baked in before the first
  one lands.
- The release wheel is a zip that carries the native binaries, so no pip, no
  venv and no system interpreter are involved. That keeps the install as small
  as rtk's bare-binary install.

### Essential Design Decisions

- The fragment follows `rtk.sh` (per-architecture digest, named missing pins,
  layout check, version probe) rather than the codespell or pyyaml pip
  pattern, because nothing here needs pip.
- The wheel's platform tag is written into the fragment for each
  architecture. If a bump changes upstream's tag, the fetch 404s instead of
  installing bytes the manifest never pinned.
- `UV_TOOLCHAIN_BIN_DIR` overrides `/usr/local/bin` for the tests only, as
  `TOKENECONOMIZER_BIN_DIR` does.
- `uv` is not in `REQUIRED_REPO_TOOLCHAIN_COMMANDS`, because no monitored
  repository's gate invokes it yet. `repos` names this repository.

### Undiscoverable Facts

- 0.13.14 is the uv version the GRQ hosts pin. Its wheels were uploaded to
  PyPI on 2026-12-10, outside the 24-hour release-age window.
- Both digests are PyPI's own sha256 values from
  `https://pypi.org/pypi/uv/0.13.14/json`. A local download of each wheel
  matched them, and `unzip -l` showed `uv` and `uvx` under
  `uv-0.13.14.data/scripts/`.
- The downloaded uv binary was not run where this was written. The
  `toolchain_selfcheck_test.ts` fixture records only the leading
  `uv <version>` token. The real `--version` banner is checked by the
  fragment's own probe and by `container-build.yml` when the image is built.

## Evidence

Manual sections read: `docs/CONTAINER-IMAGE.md` (fragments; the Python tools
under semgrep), `docs/CONTAINER.md` (toolchain table, fragment list),
`CONTRIBUTING.md`, `CODING-STANDARDS.md` (PR Summary and Evidence) and
`SECURITY.md` (release-age quarantine). Docs updated:
`docs/CONTAINER-IMAGE.md`, `docs/CONTAINER.md` and
`docs/audits/dependency-inventory.md`.

- Before the fragment existed, the seven new `uv` tests in
  `worker/deno/tests/install_toolchains_test.ts` all failed. After it, they
  pass.
- Each existing completeness test failed for the new entry until its half was
  added:
  - `container_image_hash_test.ts`: `container/toolchains/uv.sh is not in
    CONTAINER_IMAGE_INPUTS`.
  - `toolchain_selfcheck_test.ts`: `pins "uv" … but REAL_IMAGE_OUTPUT carries
    no fixture`.
  - `container_manifest_test.ts`, with the Containerfile id removed as a
    check: `Containerfile never installs toolchain "uv"`.
- The stripped Containerfile is 14,738 bytes against the 14,750 cap
  (14,735 before).
- `deno task check:manifests` passed (852 passed, 0 failed). `deno fmt
  --check`, `deno lint`, `deno check`, `shellcheck` on the fragment and
  `supply-chain-gate` were clean.
- 43 test files that read `container/tools.json`, the container docs, the
  inventory or the image inputs were run together: 1,620 passed. The 3 that
  failed are the `tokeneconomizer.sh` symlink-escape tests in
  `install_toolchains_test.ts`, which also fail on an unmodified `main` in the
  same sandbox. The fourth failure, the self-check fixture above, was then
  fixed.
- Not run locally: the full `./quality.sh` gate and the image build. CI's
  `container-build.yml` is what installs and probes the real wheel.

## Test Plan

- Added in `worker/deno/tests/install_toolchains_test.ts`, each driving the
  real `container/toolchains/uv.sh` with stub `curl`/`uname` and a fixture
  wheel built with Python's `zipfile`:
  - `container/tools.json` pins uv as a fragment with `uv` and `uvx` and one
    digest per architecture.
  - A missing pin aborts before downloading.
  - An unsupported architecture aborts before downloading, naming it.
  - A tampered download aborts before unpacking.
  - A verified wheel without uv's scripts aborts before installing.
  - A verified wheel installs `uv` and `uvx` at mode 0755, and the probe
    reports the pin.
  - A binary that reports another version aborts.
- Modified: `worker/deno/tests/toolchain_selfcheck_test.ts` gains the `uv`
  entry in `REAL_IMAGE_OUTPUT`.
