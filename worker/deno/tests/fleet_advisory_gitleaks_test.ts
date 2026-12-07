import { assertEquals } from "@std/assert";
import { commandOutputWithTimeout } from "../lib/subprocess_timeout.ts";

let available = true;
try {
  const probe = await commandOutputWithTimeout("gitleaks", {
    args: ["version"],
    stdin: "null",
    stdout: "null",
    stderr: "piped",
    timeoutMs: 5000,
  });
  if (!probe.success) throw new Error(new TextDecoder().decode(probe.stderr));
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) throw error;
  available = false;
}

Deno.test({
  name:
    "native Gitleaks exempts only bundled header constants and still detects a private key on the same line",
  // Developer hosts may lack the CLI; the container and CI provide the pinned scanner.
  ignore: !available,
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "advisory-gitleaks-" });
    try {
      const artifact = await Deno.readTextFile(
        new URL("../../../quality/fleet-advisory.js", import.meta.url),
      );
      const file = `${dir}/gate.js`;
      const report = `${dir}/report.json`;
      const config =
        new URL("../../../.github/gitleaks.toml", import.meta.url).pathname;
      const scan = async () => {
        const output = await commandOutputWithTimeout("gitleaks", {
          args: [
            "dir",
            "--config",
            config,
            "--redact",
            "--no-banner",
            "--report-format",
            "json",
            "--report-path",
            report,
            dir,
          ],
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
          timeoutMs: 5000,
        });
        if (![0, 1].includes(output.code)) {
          throw new Error(new TextDecoder().decode(output.stderr));
        }
        const findings = JSON.parse(await Deno.readTextFile(report)) as {
          RuleID: string;
          File: string;
        }[];
        await Deno.remove(report);
        return { code: output.code, findings };
      };
      await Deno.writeTextFile(file, artifact);
      assertEquals(await scan(), { code: 0, findings: [] });
      const pair = await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      );
      const bytes = new Uint8Array(
        await crypto.subtle.exportKey("pkcs8", pair.privateKey),
      );
      const body = btoa(String.fromCharCode(...bytes));
      const header = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
      const footer = ["-----END ", "PRIVATE KEY-----"].join("");
      // Put the key on the final line of the exact exempt constant sequence.
      const location = artifact.indexOf("const isPkcs8 = pem.includes(");
      if (location < 0) {
        throw new Error("bundled header-constant layout changed");
      }
      const end = artifact.indexOf("\n", location);
      await Deno.writeTextFile(
        file,
        `${artifact.slice(0, end)} ${header}\n${body}\n${footer}${
          artifact.slice(end)
        }`,
      );
      const rejected = await scan();
      assertEquals(rejected.code, 1);
      assertEquals(rejected.findings.map((finding) => finding.RuleID), [
        "private-key",
      ]);
      assertEquals(
        rejected.findings.every((finding) => finding.File.endsWith("gate.js")),
        true,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
