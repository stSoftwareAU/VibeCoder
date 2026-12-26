#!/bin/bash
# Build the worker's Rust binary (container/vibecoder) and put it on the
# runner's PATH, for the Deno tests that call it.
#
# The compiler is the one container/tools.json pins, so CI and the image build
# agree. rustup ships with the GitHub-hosted runners and verifies what it
# downloads. The crate has no dependencies, so the build itself is offline.
#
# Australian English is used throughout (behaviour, colour, organisation).
set -euo pipefail

cd "$(dirname "$0")/../.."
version="$(jq -er '.toolchains[] | select(.id == "rust") | .version' container/tools.json)"
rustup toolchain install "$version" --profile minimal \
  --component clippy --component rustfmt --no-self-update
rustup default "$version"
cargo install --locked --offline --path container/vibecoder
vibecoder --version
