/**
 * The agent credential mask (Issue #5879): a masked agent cannot read the
 * worker's GitHub App key or gh config by path, cannot unmount the mask, and
 * still writes its checkout as the worker's uid.
 *
 * The mask needs unprivileged user namespaces. Where `unshare --user --mount`
 * is refused (for example Ubuntu 24.04 with the AppArmor restriction on
 * unprivileged user namespaces), the namespace tests are ignored rather than
 * failed, because the mask cannot be applied on that host.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";
import {
  agentCredentialMaskPaths,
  maskedAgentSpawn,
  probeAgentCredentialMask,
} from "../lib/agent_credential_mask.ts";

const ids = { uid: Deno.uid()!, gid: Deno.gid()! };

// CI hosts that forbid unprivileged user namespaces (for example Ubuntu 24.04
// with the AppArmor restriction) cannot start `unshare --user --mount`, so the
// namespace tests below are ignored there.
const maskAvailable = (await probeAgentCredentialMask([], ids)).ok;

Deno.test("agentCredentialMaskPaths drops relative, empty and duplicate paths and never masks the agent's cwd or token directory (Issue #5879)", () => {
  assertEquals(
    agentCredentialMaskPaths({
      appKeyPath: "/k/app.pem",
      workerGhConfigDir: "/w/gh",
      home: "/h",
      keep: ["/w/gh/sub"],
    }),
    ["/k/app.pem", "/h/.config/gh"],
  );
  assertEquals(
    agentCredentialMaskPaths({
      appKeyPath: "app.pem",
      workerGhConfigDir: "/w/gh",
      keep: [],
    }),
    ["/w/gh"],
  );
  assertEquals(
    agentCredentialMaskPaths({
      appKeyPath: "/k/app.pem",
      workerGhConfigDir: "/k//app.pem",
      home: "/h",
      keep: [],
    }),
    ["/k/app.pem", "/h/.config/gh"],
  );
  assertEquals(
    agentCredentialMaskPaths({
      appKeyPath: "",
      workerGhConfigDir: undefined,
      home: undefined,
      keep: [],
    }),
    [],
  );
  assertEquals(
    agentCredentialMaskPaths({
      appKeyPath: "/k/app.pem",
      workerGhConfigDir: "/w/gh",
      home: "/h",
      keep: ["/elsewhere/checkout"],
    }),
    ["/k/app.pem", "/w/gh", "/h/.config/gh"],
  );
  assertEquals(
    agentCredentialMaskPaths({
      appKeyPath: "/k/app.pem",
      workerGhConfigDir: "/w/gh",
      home: "/h",
      keep: ["/h/.config/gh"],
    }),
    ["/k/app.pem", "/w/gh"],
  );
});

Deno.test({
  name:
    "the masked agent cannot read the App key or the worker's gh config, cannot unmount the mask, and still writes the checkout as the worker's uid (Issue #5879)",
  ignore: !maskAvailable,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "agent_mask_5879_" });
    try {
      await Deno.mkdir(`${dir}/gh`);
      await Deno.writeTextFile(
        `${dir}/gh/hosts.yml`,
        "ghs_test_hosts_secret\n",
      );
      await Deno.writeTextFile(`${dir}/app.pem`, "ghs_test_app_key_secret\n");
      await Deno.writeTextFile(`${dir}/visible.txt`, "visible-ok\n");
      await Deno.mkdir(`${dir}/work`);

      const masks = [`${dir}/gh`, `${dir}/app.pem`];
      const probe = await probeAgentCredentialMask(masks, ids);
      assert(
        probe.ok,
        `the mask did not verify: ${probe.ok ? "" : probe.reason}`,
      );

      const script = [
        `cat ${dir}/gh/hosts.yml 2>&1`,
        `cat ${dir}/app.pem 2>&1`,
        `cat ${dir}/visible.txt 2>&1`,
        `umount ${dir}/gh 2>&1`,
        `umount ${dir}/app.pem 2>&1`,
        `cat ${dir}/gh/hosts.yml 2>&1`,
        `cat ${dir}/app.pem 2>&1`,
        "id -u",
        "echo out > written.txt",
      ].join("; ");
      const masked = maskedAgentSpawn("/bin/sh", ["-c", script], masks, ids);
      const out = await new Deno.Command(masked.binary, {
        args: masked.args,
        cwd: `${dir}/work`,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      const stdout = new TextDecoder().decode(out.stdout);

      assertFalse(
        stdout.includes("ghs_test_hosts_secret"),
        `the agent read the gh config: ${stdout}`,
      );
      assertFalse(
        stdout.includes("ghs_test_app_key_secret"),
        `the agent read the App key: ${stdout}`,
      );
      // Positive control: the mask hides only the named paths.
      assertStringIncludes(stdout, "visible-ok");
      assertStringIncludes(stdout, String(Deno.uid()));
      assertEquals(
        Deno.statSync(`${dir}/work/written.txt`).uid,
        Deno.uid(),
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("probeAgentCredentialMask reports the cause and is not ok when unshare cannot start (Issue #5879)", async () => {
  const result = await probeAgentCredentialMask(
    [],
    ids,
    "/nonexistent/vibe-unshare",
  );
  if (result.ok) {
    throw new Error("the probe reported ok with no unshare binary");
  }
  assert(
    result.reason.includes("No such file"),
    `the reason did not name the cause: ${result.reason}`,
  );
});

Deno.test({
  name:
    "probeAgentCredentialMask is ok only when the mask really hides the path (Issue #5879)",
  ignore: !maskAvailable,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "agent_mask_probe_5879_" });
    try {
      await Deno.writeTextFile(`${dir}/app.pem`, "ghs_test_app_key_secret\n");
      const result = await probeAgentCredentialMask(
        [`${dir}/app.pem`],
        ids,
      );
      assertEquals(result.ok, true);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
