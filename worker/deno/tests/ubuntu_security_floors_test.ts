import { assertEquals, assertStringIncludes } from "@std/assert";

/** Run a bash script from the repository root and return its stdout. */
async function runGuardScript(script: string): Promise<string> {
  const result = await new Deno.Command("bash", {
    args: ["-c", script],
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
  return output;
}

// The guard and dpkg version comparator target Ubuntu, not macOS or Windows.
Deno.test({
  name:
    "Ubuntu security floors - USN-9928-1 and USN-9929-1 upgrade installed source groups",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const output = await runGuardScript(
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

Deno.test({
  name:
    "Ubuntu security floors - USN-9927-1 upgrades installed SQLite packages to each release's floor",
  ignore: Deno.build.os !== "linux",
  async fn() {
    // release, shipped image version, advisory floor, glibc floor
    const releases = [
      ["22.04", "3.37.2-2ubuntu0.10", "3.37.2-2ubuntu0.13", "2.35-0ubuntu3.19"],
      ["24.04", "3.45.1-1ubuntu2.11", "3.45.1-1ubuntu2.15", "2.39-0ubuntu8.13"],
      ["26.04", "3.46.1-9ubuntu0.5", "3.46.1-9ubuntu0.7", "2.43-2ubuntu2.8"],
    ] as const;
    const output = await runGuardScript(
      `set -euo pipefail
source .github/scripts/test-ubuntu-security-floors.sh
inventory() {
    printf 'ii \\tlibc6:amd64\\tglibc\\t%s\\n' "$1" > "$tmp/inventory"
    printf 'ii \\tsqlite3\\tsqlite3\\t%s\\nii \\tlibsqlite3-dev:amd64\\tsqlite3\\t%s\\n' "$2" "$2" >> "$tmp/inventory"
    : > "$tmp/calls"
}
while read -r release image floor glibc_floor; do
    # The shipped revision may not pass when APT leaves it installed.
    scenario=still_stale
    inventory "$glibc_floor" "$image"
    assert_failure ubuntu "$release"
    grep -Fx 'env DEBIAN_FRONTEND=noninteractive apt-get -y --only-upgrade --no-install-recommends --no-remove install sqlite3 libsqlite3-dev:amd64' "$tmp/calls"
    scenario=patched
    inventory "$glibc_floor" "$floor"
    assert_success ubuntu "$release"
    [[ ! -s "$tmp/calls" ]]
done <<'SQLITE'
${releases.map((row) => row.join(" ")).join("\n")}
SQLITE
`,
    );
    for (const [, image, floor] of releases) {
      assertStringIncludes(output, `sqlite3: ${image} (minimum ${floor})`);
    }
  },
});
