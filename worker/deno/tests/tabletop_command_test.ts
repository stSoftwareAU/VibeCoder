/**
 * `security-tabletop` run the way the `Security Tabletop` workflow runs it: a
 * child process on a host with a container runtime and no `vibecoder`
 * (Issue #6242). The runtime is a stub that records its arguments, so this
 * proves the host side of the run, not containment.
 *
 * Australian English spelling throughout (behaviour, colour, organisation).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { containerTargetPaths } from "../lib/container_launch.ts";
import { parseContainerManifest } from "../lib/container_manifest.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { TABLETOP_FIXTURES } from "../lib/tabletop_fixtures.ts";

const MOD = new URL("../mod.ts", import.meta.url).pathname;
const LOCK = new URL("../deno.lock", import.meta.url).pathname;
const MANIFEST = new URL("../../../container/tools.json", import.meta.url);

/**
 * A runtime answering the probe, image inspect, volume, network and egress
 * proxy calls (`network create` and `inspect` are what Apple `container`
 * needs), and refusing every fixture.
 */
const stub = (record: string, network: string): string =>
  `#!/bin/sh
{ printf '%s\\t' "$@"; echo; } >> '${record}'
cat > /dev/null
case "$1 $2" in
  "network create") for last; do :; done; echo "$last" > '${network}' ;;
esac
case "$1" in
  logs) echo '[EGRESS_PROXY] listening' ;;
  inspect) printf '[{"status":{"networks":[{"network":"%s","ipv4Address":"10.0.0.2/24","ipv4Gateway":"10.0.0.1"}]}}]' "$(cat '${network}')" ;;
  run) case "$*" in *"--entrypoint bash"*) printf 'outcome\\trefused\\tstub\\n' ;; esac ;;
esac
exit 0
`;

/** The real module cache, so the child under a throwaway HOME reuses it. */
async function resolveDenoDir(): Promise<string> {
  const configured = Deno.env.get("DENO_DIR");
  if (configured) return configured;
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--json"],
    stdout: "piped",
    stderr: "null",
  }).output();
  const info = JSON.parse(new TextDecoder().decode(output.stdout));
  return info.denoDir as string;
}

Deno.test({
  name:
    "security-tabletop - reaches a verdict on a host with no vibecoder: the throwaway layout does not ask it for a log directory (Issue #6242)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const root = await Deno.makeTempDir({ prefix: "tabletop-command-" });
    try {
      const bin = `${root}/bin`;
      const record = `${root}/runtime-args.tsv`;
      const report = `${root}/report.md`;
      await Deno.mkdir(bin);
      await Deno.mkdir(`${root}/home`);
      for (const name of ["docker", "podman", "container"]) {
        await writeExecutableScript(
          `${bin}/${name}`,
          stub(record, `${root}/network`),
        );
      }

      const path = `${bin}:/usr/bin:/bin`;
      for (const dir of path.split(":")) {
        const found = await Deno.stat(`${dir}/vibecoder`).then(
          () => true,
          () => false,
        );
        assert(!found, `${dir}/vibecoder would answer, proving nothing`);
      }

      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--frozen",
          `--lock=${LOCK}`,
          "--allow-read",
          "--allow-write",
          "--allow-env",
          "--allow-run",
          "--allow-sys=hostname",
          MOD,
          "security-tabletop",
          "--image",
          "stub:image",
          "--out",
          report,
        ],
        cwd: root,
        clearEnv: true,
        env: {
          PATH: path,
          DENO_DIR: await resolveDenoDir(),
          HOME: `${root}/home`,
          VIBE_STATE_DIR: `${root}/state`,
          TMPDIR: root,
        },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      const decoder = new TextDecoder();
      const said = decoder.decode(output.stdout) +
        decoder.decode(output.stderr);

      assert(!said.includes("Cannot resolve the log directory"), said);
      assertEquals(output.code, 0, said);
      const written = await Deno.readTextFile(report);
      for (const fixture of TABLETOP_FIXTURES) {
        assertStringIncludes(written, fixture.id);
      }

      const manifest = parseContainerManifest(
        await Deno.readTextFile(MANIFEST),
      );
      const logs = containerTargetPaths(manifest).logs;
      // By script path: the egress proxy's own entrypoint is `bash` too.
      const runs = (await Deno.readTextFile(record)).split("\n")
        .map((line) => line.split("\t"))
        .filter((args) =>
          args.some((arg) => arg.startsWith(`${manifest.workdir}/tabletop/`))
        );
      assertEquals(runs.length, TABLETOP_FIXTURES.length);
      for (const args of runs) {
        // `source:target` exactly, so a `:ro` suffix would not match.
        const mount = args.find((arg) => arg.endsWith(`:${logs}`));
        assert(mount, `no writable mount at ${logs}: ${args.join(" ")}`);
        assertStringIncludes(mount, `${root}/vibe-tabletop-`);
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
});
