/**
 * Tests for checkout_vibecoder.ts (Issue #6236), with a stub `cargo`.
 *
 * Australian English spelling used throughout.
 */

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { withCheckoutVibecoder } from "../lib/checkout_vibecoder.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { runDenoTests } from "../lib/quality_gate.ts";

/** Writes an executable `vibecoder` under whatever `--target-dir` names. */
const BUILDING_CARGO = `#!/bin/sh
dir=
while [ $# -gt 0 ]; do
  [ "$1" = "--target-dir" ] && dir=$2
  shift
done
mkdir -p "$dir/release"
printf '#!/bin/sh\\necho built\\n' > "$dir/release/vibecoder"
chmod +x "$dir/release/vibecoder"
`;

const FAILING_CARGO = `#!/bin/sh
echo "error[E0425]: fixture compile failure" >&2
exit 101
`;

/** A temp checkout whose PATH holds an older `vibecoder` and maybe `cargo`. */
async function withFixture(
  cargo: string | null,
  run: (root: string, env: Record<string, string>) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "checkout_vibecoder_" });
  try {
    const bin = `${root}/bin`;
    await Deno.mkdir(bin);
    await writeExecutableScript(`${bin}/vibecoder`, "#!/bin/sh\necho old\n");
    if (cargo !== null) await writeExecutableScript(`${bin}/cargo`, cargo);
    // The system directories serve the stub's mkdir and chmod. With no stub
    // they are left out, so a host cargo cannot be found.
    const PATH = cargo === null ? bin : `${bin}:/usr/bin:/bin`;
    await run(root, { PATH });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

/** What `vibecoder` prints when resolved on `env`'s PATH. */
async function vibecoderSays(env: Record<string, string>): Promise<string> {
  const output = await new Deno.Command("vibecoder", {
    env,
    clearEnv: true,
    stdin: "null",
  }).output();
  return new TextDecoder().decode(output.stdout).trim();
}

Deno.test("withCheckoutVibecoder - the checkout's build wins over an older binary", async () => {
  await withFixture(BUILDING_CARGO, async (root, env) => {
    assertEquals(await vibecoderSays(env), "old");
    const built = await withCheckoutVibecoder(env, root);
    assert(built.PATH!.startsWith(`${root}/target/release:`), built.PATH);
    assertEquals(await vibecoderSays(built), "built");
  });
});

Deno.test("withCheckoutVibecoder - builds into CARGO_TARGET_DIR when set", async () => {
  await withFixture(BUILDING_CARGO, async (root, env) => {
    const built = await withCheckoutVibecoder(
      { ...env, CARGO_TARGET_DIR: `${root}/elsewhere` },
      root,
    );
    assert(built.PATH!.startsWith(`${root}/elsewhere/release:`), built.PATH);
    assertEquals(await vibecoderSays(built), "built");
  });
});

Deno.test("withCheckoutVibecoder - without cargo the env is unchanged", async () => {
  await withFixture(null, async (root, env) => {
    assertEquals(await withCheckoutVibecoder(env, root), { ...env });
  });
});

Deno.test("withCheckoutVibecoder - a failed build carries cargo's stderr", async () => {
  await withFixture(FAILING_CARGO, async (root, env) => {
    const error = await assertRejects(
      () => withCheckoutVibecoder(env, root),
      Error,
      "container/vibecoder",
    );
    assertStringIncludes(error.message, "fixture compile failure");
  });
});

Deno.test("runDenoTests - a crate that cannot build fails the check", async () => {
  await withFixture(FAILING_CARGO, async (root, env) => {
    const result = await runDenoTests(
      {
        scriptDir: root,
        denoDir: root,
        options: { strict: false, sequential: true, validatePrompts: false },
      },
      "true",
      env,
    );
    assertEquals(result.status, "FAILED");
    assertStringIncludes(result.output, "fixture compile failure");
  });
});
