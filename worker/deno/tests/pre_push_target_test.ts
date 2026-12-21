/** Dependency lookup failures must never reuse the claiming checkout's checks. */

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { dependencyPrePushInputs } from "../lib/pre_push_target.ts";
import type { RunCommand } from "../lib/cross_repo_fix.ts";

const MANIFEST =
  '[dependencies]\ncore = { git = "https://github.com/stSoftwareAU/core.git" }\n';

function runner(
  opts: { origin?: string; manifest?: string; failure?: string } = {},
): RunCommand {
  return (argv) => {
    if (argv[0] === "git") {
      return Promise.resolve(
        opts.failure ? { success: false, stdout: "", stderr: opts.failure } : {
          success: true,
          stdout: opts.origin ?? "https://github.com/stSoftwareAU/core.git",
          stderr: "",
        },
      );
    }
    // The raw Contents endpoint's successful and absent-file responses.
    return Promise.resolve(
      argv[2] === "repos/stSoftwareAU/claim/contents/Cargo.toml"
        ? { success: true, stdout: opts.manifest ?? MANIFEST, stderr: "" }
        : { success: false, stdout: "", stderr: "Not Found (HTTP 404)" },
    );
  };
}

const configured = {
  "stSoftwareAU/Core": ["test -f dependency.txt"],
  "stSoftwareAU/claim": ["false"],
};
const stable = () => Promise.resolve("stable");

Deno.test("dependency pre-push: HTTPS and SSH identities select the target's commands and base; unconfigured means no pre-flight", async () => {
  for (
    const origin of [
      "https://github.com/stSoftwareAU/core.git",
      "git@github.com:stSoftwareAU/core.git",
      "ssh://git@github.com/stSoftwareAU/core",
    ]
  ) {
    const inputs = await dependencyPrePushInputs(
      "/checkout",
      "stSoftwareAU/claim",
      configured,
      { runner: runner({ origin }), defaultBranch: stable },
    );
    assertEquals(inputs.preFlightCommands, ["test -f dependency.txt"]);
    assertEquals(inputs.compareRef, "origin/stable");
  }
  const inputs = await dependencyPrePushInputs(
    "/checkout",
    "stSoftwareAU/claim",
    {},
    { runner: runner(), defaultBranch: stable },
  );
  assertEquals(inputs.preFlightCommands, []);
  assertEquals(inputs.compareRef, "origin/stable");
});

Deno.test("dependency pre-push: missing claim, failed origin, invalid origin, undeclared target and unknown base refuse lookup", async () => {
  await assertRejects(
    () => dependencyPrePushInputs("/checkout", undefined, configured),
    Error,
    "no claiming repository",
  );
  await assertRejects(
    () =>
      dependencyPrePushInputs("/checkout", "stSoftwareAU/claim", configured, {
        runner: runner({ failure: "error: No such remote 'origin'" }),
      }),
    Error,
    "No such remote 'origin'",
  );
  for (
    const origin of [
      "https://example.com/stSoftwareAU/core.git",
      "https://github.com/external/core.git",
      "https://user:password@github.com/stSoftwareAU/core.git",
      "https://github.com/stSoftwareAU/core?other=repo",
      "https://github.com/stSoftwareAU/core/extra",
      "https://github.com/stSoftwareAU/core.git#branch",
      "https://github.com:8443/stSoftwareAU/core",
      "ftp://github.com/stSoftwareAU/core",
    ]
  ) {
    await assertRejects(
      () =>
        dependencyPrePushInputs("/checkout", "stSoftwareAU/claim", configured, {
          runner: runner({ origin }),
          defaultBranch: stable,
        }),
      Error,
      "origin must identify an internal GitHub repository",
    );
  }
  await assertRejects(
    () =>
      dependencyPrePushInputs("/checkout", "stSoftwareAU/claim", configured, {
        runner: runner({ origin: "/local/remote.git" }),
        defaultBranch: stable,
      }),
    TypeError,
    "Invalid URL",
  );
  await assertRejects(
    () =>
      dependencyPrePushInputs("/checkout", "stSoftwareAU/claim", configured, {
        runner: runner({ manifest: '[package]\nname = "claim"\n' }),
        defaultBranch: stable,
      }),
    Error,
    "core is not a dependency stSoftwareAU/claim declares",
  );
  await assertRejects(
    () =>
      dependencyPrePushInputs("/checkout", "stSoftwareAU/claim", configured, {
        runner: () =>
          Promise.resolve({
            success: false,
            stdout: "",
            stderr: "Not Found (HTTP 404)",
          }),
      }),
    Error,
    "cannot read dependency origin",
  );
  await assertRejects(
    () =>
      dependencyPrePushInputs("/checkout", "stSoftwareAU/claim", configured, {
        runner: runner(),
        defaultBranch: () => Promise.resolve(null),
      }),
    Error,
    "cannot determine dependency comparison base",
  );
  const allowed = await dependencyPrePushInputs(
    "/checkout",
    "stSoftwareAU/claim",
    configured,
    { runner: runner(), defaultBranch: stable },
  );
  assertEquals(allowed.preFlightCommands, ["test -f dependency.txt"]);
});

Deno.test("dependency pre-push: an unreadable manifest cannot authorise a target", async () => {
  const realShape = runner();
  const unavailable: RunCommand = (argv) =>
    argv[0] === "git" ? realShape(argv) : Promise.resolve({
      success: false,
      stdout: "",
      stderr: "gh: Not Found (HTTP 404)",
    });
  const error = await assertRejects(
    () =>
      dependencyPrePushInputs("/checkout", "stSoftwareAU/claim", configured, {
        runner: unavailable,
        defaultBranch: stable,
      }),
    Error,
    "no dependency manifest could be read",
  );
  assertStringIncludes(error.message, "dependency pre-push lookup refused");
  const allowed = await dependencyPrePushInputs(
    "/checkout",
    "stSoftwareAU/claim",
    configured,
    { runner: runner(), defaultBranch: stable },
  );
  assertEquals(allowed.compareRef, "origin/stable");
});
