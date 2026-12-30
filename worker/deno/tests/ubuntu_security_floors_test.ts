import { assertEquals, assertStringIncludes } from "@std/assert";

// The guard and dpkg version comparator target Ubuntu, not macOS or Windows.
Deno.test({
  name:
    "Ubuntu security floors - USN-9928-1 and USN-9929-1 upgrade installed source groups",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const result = await new Deno.Command("bash", {
      args: [".github/scripts/test-ubuntu-security-floors.sh"],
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
      "sudo: 1.9.15p5-3ubuntu5.24.04.6~1 (minimum 1.9.15p5-3ubuntu5.24.04.6)",
    );
    assertStringIncludes(
      output,
      "curl: 7.81.0-1ubuntu1.33~1 (minimum 7.81.0-1ubuntu1.33)",
    );
    assertStringIncludes(
      output,
      "install curl sudo sudo-ldap libcurl4t64:i386",
    );
  },
});
