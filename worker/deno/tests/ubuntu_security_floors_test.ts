import { assertEquals, assertStringIncludes } from "@std/assert";

// The guard and dpkg version comparator target Ubuntu, not macOS or Windows.
Deno.test({
  name:
    "Ubuntu security floors - USN-9928-1 and USN-9929-1 upgrade installed source groups",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const result = await new Deno.Command("bash", {
      args: [
        "-c",
        `set -euo pipefail
source .github/scripts/test-ubuntu-security-floors.sh
# Reuse the existing inventory/APT seam, even with the base branch's fixtures.
# Neither old revision may pass when APT leaves the installed versions stale.
scenario=still_stale
fixture 2.39-0ubuntu8.13 3.0.13-0ubuntu3.18 8.5.0-2ubuntu10.17 > "$tmp/inventory"
printf 'ii \\tsudo\\tsudo\\t1.9.15p5-3ubuntu5.24.04.5\\n' >> "$tmp/inventory"
: > "$tmp/calls"
assert_failure ubuntu 24.04
grep -Fx 'env DEBIAN_FRONTEND=noninteractive apt-get -y --only-upgrade --no-install-recommends --no-remove install curl sudo' "$tmp/calls"
# The same installed package set at the published floors is a no-op.
scenario=patched
fixture 2.39-0ubuntu8.13 3.0.13-0ubuntu3.18 8.5.0-2ubuntu10.18 > "$tmp/inventory"
printf 'ii \\tsudo\\tsudo\\t1.9.15p5-3ubuntu5.24.04.6\\n' >> "$tmp/inventory"
: > "$tmp/calls"
assert_success ubuntu 24.04
[[ ! -s "$tmp/calls" ]]
`,
      ],
      cwd: new URL("../../../", import.meta.url),
      clearEnv: true,
      env: { PATH: "/usr/bin:/bin" },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const output = new TextDecoder().decode(result.stdout);
    assertEquals(
      result.code,
      0,
      new TextDecoder().decode(result.stderr) + output,
    );
    assertStringIncludes(
      output,
      "sudo: 1.9.15p5-3ubuntu5.24.04.5 (minimum 1.9.15p5-3ubuntu5.24.04.6)",
    );
    assertStringIncludes(
      output,
      "curl: 8.5.0-2ubuntu10.17 (minimum 8.5.0-2ubuntu10.18)",
    );
    assertStringIncludes(
      output,
      "install curl sudo\n",
    );
  },
});
