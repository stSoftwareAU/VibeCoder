#!/usr/bin/env bash
# Run the image's real Codex CLI through the worker's provider adapter against
# loopback servers, without network access (Issue #6268).
set -euo pipefail
image="${1:?built image with the codex provider required}"
repo=$(cd "$(dirname "$0")/../.." && pwd)
docker run --rm --network none \
  --volume "${repo}:/workspace:ro" --workdir /workspace \
  --env DENO_DIR=/tmp/codex-deno-cache \
  --entrypoint bash "${image}" -c '
    set -euo pipefail
    mkdir -p "$DENO_DIR"
    cp -a "$VIBE_DENO_SEED_DIR/." "$DENO_DIR/"
    codex --version
    deno run --cached-only --frozen --config worker/deno/deno.json \
      --lock worker/deno/deno.lock --allow-read --allow-write --allow-env \
      --allow-run --allow-net=127.0.0.1 \
      .github/scripts/codex-provider-smoke.ts
  ' < /dev/null
