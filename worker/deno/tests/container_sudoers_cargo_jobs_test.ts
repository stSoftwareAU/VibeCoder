/**
 * The image's sudo rule keeps the guest's cargo job cap through the agent's
 * own `sudo -u agent` commands (Issue #6069).
 *
 * The script proves the behaviour itself during every image build. This test runs the script's own writes against a scratch file, so a wrong scope
 * or a wider grant fails without an image build.
 */
import { assertEquals } from "@std/assert";

const SCRIPT = new URL(
  "../../../container/vibe-agent-sudoers.sh",
  import.meta.url,
);

Deno.test({
  name:
    "vibe-agent-sudoers.sh - keeps only CARGO_BUILD_JOBS for commands run as agent (Issue #6069)",
  permissions: { read: true, write: true, run: ["bash"] },
  ignore: Deno.build.os === "windows",
  async fn() {
    const dir = await Deno.makeTempDir();
    try {
      const rules = `${dir}/vibe-agent`;
      const script = (await Deno.readTextFile(SCRIPT))
        .replaceAll("/etc/sudoers.d/vibe-agent", rules)
        .split(/^visudo /m)[0]!;
      const run = await new Deno.Command("bash", { args: ["-c", script] })
        .output();
      assertEquals(run.success, true, new TextDecoder().decode(run.stderr));
      // `Defaults>agent` scopes by the account the command runs as. A
      // `Defaults>vibe` line parses but matches nothing on this drop.
      assertEquals((await Deno.readTextFile(rules)).trim().split("\n"), [
        "vibe ALL=(agent) NOPASSWD: ALL",
        'Defaults>agent env_keep += "CARGO_BUILD_JOBS"',
      ]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
