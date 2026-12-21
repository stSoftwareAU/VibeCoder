#!/usr/bin/env bash
# Exercise the candidate image without runtime network access (issue 6046).
set -euo pipefail
image="${1:?built image required}"
repo=$(cd "$(dirname "$0")/../.." && pwd)
docker image inspect --format 'Browser smoke candidate: {{.Id}} ({{.Os}}/{{.Architecture}})' "${image}"
docker run --rm --network none \
  --volume "${repo}:/workspace:ro" --workdir /workspace \
  --env DEBUG=pw:browser --env DENO_DIR=/tmp/browser-deno-cache --env HOME=/tmp/browser-home \
  --entrypoint bash "${image}" -c '
    set -euo pipefail
    mkdir -p "$DENO_DIR" "$HOME"
    cp -a "$VIBE_DENO_SEED_DIR/." "$DENO_DIR/"
    deno run --cached-only --frozen --preload worker/deno/setup/playwright_fs_preload.ts --config worker/deno/deno.json \
      --lock worker/deno/deno.lock --allow-read --allow-write --allow-env \
      --allow-run --allow-sys --allow-net=127.0.0.1 \
      .github/scripts/browser-security-smoke.ts
  ' < /dev/null
