#!/usr/bin/env bash
# Run the image's real Gemini CLI through the worker's provider adapter against
# a loopback model server, without network access (Issue #6017).
set -euo pipefail
image="${1:?built image with the gemini provider required}"
repo=$(cd "$(dirname "$0")/../.." && pwd)
docker run --rm --network none \
  --volume "${repo}:/workspace:ro" --workdir /workspace \
  --env DENO_DIR=/tmp/gemini-deno-cache \
  --entrypoint bash "${image}" -c '
    set -euo pipefail
    mkdir -p "$DENO_DIR"
    cp -a "$VIBE_DENO_SEED_DIR/." "$DENO_DIR/"
    gemini --version
    deno run --cached-only --frozen --config worker/deno/deno.json \
      --lock worker/deno/deno.lock --allow-read --allow-write --allow-env \
      --allow-run --allow-net=127.0.0.1 \
      .github/scripts/gemini-containment-smoke.ts
  ' < /dev/null
