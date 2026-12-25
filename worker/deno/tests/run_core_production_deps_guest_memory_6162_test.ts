/**
 * Production wiring of the guest-memory claim check (Issue #6162).
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import { assertEquals, assertStringIncludes } from "@std/assert";
import { createProductionRunCoreDeps } from "../lib/run_core_production_deps.ts";
import { createLogger } from "../lib/logger.ts";
import { probeHostMemoryPressure } from "../lib/memory_pressure.ts";

const GIB = 1024 ** 3;

for (
  const [available, level, shown] of [
    [522 * 1024 ** 2, "low", "522 MiB"],
    [7.5 * GIB, "ok", "7.5 GiB"],
  ] as const
) {
  Deno.test(`run_core_production_deps - checkGuestMemory reads ${shown} available as ${level} (Issue #6162)`, async () => {
    const tempDir = await Deno.makeTempDir();
    try {
      const { deps, cleanup } = await createProductionRunCoreDeps({
        repoDir: `${tempDir}/test-repo`,
        workDir: `${tempDir}/test-work`,
        githubUser: "test-user",
        logger: createLogger({ write: () => {} }),
        probeHostMemory: () =>
          probeHostMemoryPressure({
            os: "linux",
            systemMemoryInfo: () => ({ total: 7.9 * GIB, available }),
          }),
      });
      try {
        const status = await deps.checkGuestMemory!();
        assertEquals(status.level, level);
        assertStringIncludes(status.detail, shown);
      } finally {
        cleanup();
      }
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  });
}
