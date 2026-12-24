/**
 * The agent credential mask (Issue #5879): a masked agent cannot read the
 * worker's GitHub App key or gh config by path, cannot unmount the mask, and
 * still writes its checkout as the worker's uid.
 *
 * The mask needs unprivileged user namespaces. Where `unshare --user --mount`
 * is refused (for example Ubuntu 24.04 with the AppArmor restriction on
 * unprivileged user namespaces), the namespace tests check for it inside the
 * test body and return early with a warning, because the mask cannot be applied
 * on that host. Nothing here needs a `--allow-sys` grant: the uid comes from
 * `resolveOwnUid()`, which stats `$HOME`.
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
  agentCredentialRootMask,
  maskedAgentSpawn,
  probeAgentCredentialMask,
} from "../lib/agent_credential_mask.ts";
import { resolveOwnUid } from "../lib/private_cache_dir.ts";
import { makeAgentCredentialDir } from "../lib/agent_run_credential.ts";
import { writeExecutableScript } from "../lib/executable_script.ts";
import { userNamespacesAvailable } from "./support/user_namespaces.ts";

Deno.test({
  name:
    "agentCredentialMaskPaths drops relative, empty and duplicate paths and never masks the agent's cwd or token directory (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  fn() {
    // The identity `realPath` keeps every literal expectation below exact.
    const realPath = (p: string) => p;
    assertEquals(
      agentCredentialMaskPaths({
        appKeyPath: "/k/app.pem",
        workerGhConfigDir: "/w/gh",
        home: "/h",
        keep: ["/w/gh/sub"],
        realPath,
      }),
      ["/k/app.pem", "/h/.config/gh"],
    );
    assertEquals(
      agentCredentialMaskPaths({
        appKeyPath: "app.pem",
        workerGhConfigDir: "/w/gh",
        keep: [],
        realPath,
      }),
      ["/w/gh"],
    );
    assertEquals(
      agentCredentialMaskPaths({
        appKeyPath: "/k/app.pem",
        workerGhConfigDir: "/k//app.pem",
        home: "/h",
        keep: [],
        realPath,
      }),
      ["/k/app.pem", "/h/.config/gh"],
    );
    assertEquals(
      agentCredentialMaskPaths({
        appKeyPath: "",
        workerGhConfigDir: undefined,
        home: undefined,
        keep: [],
        realPath,
      }),
      [],
    );
    assertEquals(
      agentCredentialMaskPaths({
        appKeyPath: "/k/app.pem",
        workerGhConfigDir: "/w/gh",
        home: "/h",
        keep: ["/elsewhere/checkout"],
        realPath,
      }),
      ["/k/app.pem", "/w/gh", "/h/.config/gh"],
    );
    assertEquals(
      agentCredentialMaskPaths({
        appKeyPath: "/k/app.pem",
        workerGhConfigDir: "/w/gh",
        home: "/h",
        keep: ["/h/.config/gh"],
        realPath,
      }),
      ["/k/app.pem", "/w/gh"],
    );
    // The credential directory's gh sub-directory, the source the staged
    // config is copied from, is masked after the staged config.
    assertEquals(
      agentCredentialMaskPaths({
        appKeyPath: "/k/app.pem",
        workerGhConfigDir: "/w/gh",
        credentialGhDir: "/h/.vibe-coder/credentials/gh",
        home: "/h",
        keep: [],
        realPath,
      }),
      ["/k/app.pem", "/w/gh", "/h/.vibe-coder/credentials/gh", "/h/.config/gh"],
    );
  },
});

Deno.test({
  name:
    "agentCredentialMaskPaths never masks a symlink that resolves to the checkout's ancestor (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "agent_mask_symlink_5879_" });
    try {
      // The temp dir may itself sit under a symlinked /tmp, so expectations are
      // built from its real path.
      const realDir = Deno.realPathSync(dir);
      await Deno.mkdir(`${dir}/real/checkout`, { recursive: true });
      // `ghlink` points at the checkout's ancestor. `mount` follows symlinks, so
      // masking it would hide the checkout: the candidate must be dropped.
      await Deno.symlink(`${dir}/real`, `${dir}/ghlink`);
      assertEquals(
        agentCredentialMaskPaths({
          workerGhConfigDir: `${dir}/ghlink`,
          keep: [`${dir}/real/checkout`],
        }),
        [],
      );

      // Control: `otherlink` points at a sibling of the checkout, so it is
      // masked, and by its real path.
      await Deno.mkdir(`${dir}/other`);
      await Deno.symlink(`${dir}/other`, `${dir}/otherlink`);
      assertEquals(
        agentCredentialMaskPaths({
          workerGhConfigDir: `${dir}/otherlink`,
          keep: [`${dir}/real/checkout`],
        }),
        [`${realDir}/other`],
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "the masked agent cannot read the App key or the worker's gh config, cannot unmount the mask, and still writes the checkout as the worker's uid (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    // Needs unprivileged user namespaces: `unshare --user --mount` must be allowed.
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assertEquals(await probeAgentCredentialMask([], ownUid), { ok: true });
    assert(ownUid !== null, "the probe passed, so the worker's uid is known");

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
      const maskProbe = await probeAgentCredentialMask(masks, ownUid);
      assert(
        maskProbe.ok,
        `the mask did not verify: ${maskProbe.ok ? "" : maskProbe.reason}`,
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
      const masked = maskedAgentSpawn("/bin/sh", ["-c", script], masks);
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
      assertStringIncludes(stdout, String(ownUid));
      assertEquals(
        Deno.statSync(`${dir}/work/written.txt`).uid,
        ownUid,
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "probeAgentCredentialMask reports the cause and is not ok when unshare cannot start (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    // The spawn fails before the printed uid is compared, so the uid is not
    // what this test checks; `?? 0` keeps it independent of HOME.
    const result = await probeAgentCredentialMask(
      [],
      resolveOwnUid() ?? 0,
      "/nonexistent/vibe-unshare",
    );
    if (result.ok) {
      throw new Error("the probe reported ok with no unshare binary");
    }
    // The outer `/bin/sh` reports the missing binary: dash says "not found",
    // other shells say "No such file or directory".
    assert(
      /No such file|not found/.test(result.reason),
      `the reason did not name the cause: ${result.reason}`,
    );
  },
});

Deno.test({
  name:
    "probeAgentCredentialMask refuses without spawning when the worker's uid cannot be read (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    // The unshare path does not exist, so a spawn would report "not found". The
    // HOME reason proves the probe returned before spawning.
    const result = await probeAgentCredentialMask(
      [],
      null,
      "/nonexistent/vibe-unshare",
    );
    assertEquals(result, {
      ok: false,
      reason:
        "the worker's own uid could not be read (HOME is unset or unreadable)",
    });
  },
});

Deno.test({
  name:
    "probeAgentCredentialMask is ok only when the mask really hides the path (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    // Needs unprivileged user namespaces: `unshare --user --mount` must be allowed.
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assertEquals(await probeAgentCredentialMask([], ownUid), { ok: true });
    const dir = await Deno.makeTempDir({ prefix: "agent_mask_probe_5879_" });
    try {
      await Deno.writeTextFile(`${dir}/app.pem`, "ghs_test_app_key_secret\n");
      const result = await probeAgentCredentialMask(
        [`${dir}/app.pem`],
        ownUid,
      );
      assertEquals(result.ok, true);
      // Positive control: the mask hides the file only inside the namespace, so
      // the file still has its contents when read here.
      assertEquals(
        await Deno.readTextFile(`${dir}/app.pem`),
        "ghs_test_app_key_secret\n",
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "the root mask hides other runs' token directories and keeps the agent's own (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    // Needs unprivileged user namespaces: `unshare --user --mount` must be allowed.
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assertEquals(await probeAgentCredentialMask([], ownUid), { ok: true });
    const dir = await Deno.makeTempDir({ prefix: "agent_root_mask_5879_" });
    try {
      const root = `${Deno.realPathSync(dir)}/root`;
      const own = `${root}/own`;
      await Deno.mkdir(own, { recursive: true });
      await Deno.mkdir(`${root}/other-run`);
      await Deno.writeTextFile(`${own}/token`, "own-token");
      await Deno.writeTextFile(`${root}/other-run/token`, "other-token");

      const script = [
        `echo "other:$(cat ${root}/other-run/token 2>/dev/null || echo denied)"`,
        `echo "listing:$(ls -A ${root} | tr '\\n' ',')"`,
        `echo "own:$(cat ${root}/own/token)"`,
        `echo inside > ${root}/own/written.txt`,
      ].join("; ");
      const masked = maskedAgentSpawn(
        "/bin/sh",
        ["-c", script],
        [],
        "unshare",
        [
          { root, keep: own },
        ],
      );
      const out = await new Deno.Command(masked.binary, {
        args: masked.args,
        cwd: own,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      const stdout = new TextDecoder().decode(out.stdout);
      const stderr = new TextDecoder().decode(out.stderr);
      assert(out.success, `the masked run failed: ${stderr}`);

      assertFalse(
        stdout.includes("other-token"),
        `the agent read another run's token: ${stdout}`,
      );
      assertStringIncludes(stdout, "other:denied");
      assertStringIncludes(stdout, "listing:own,");
      assertStringIncludes(stdout, "own:own-token");
      // Positive control: a write inside the kept directory reaches the real one.
      assertEquals(
        await Deno.readTextFile(`${own}/written.txt`),
        "inside\n",
      );
      // The sibling is hidden only inside the namespace.
      assertEquals(
        await Deno.readTextFile(`${root}/other-run/token`),
        "other-token",
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "agentCredentialRootMask accepts only a direct child and never hides the agent's cwd (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  fn() {
    const realPath = (p: string) => p;
    assertEquals(
      agentCredentialRootMask({
        root: "/tmp/vibe-agent-creds-u",
        ownDir: "/tmp/vibe-agent-creds-u/run1",
        keep: ["/work/checkout"],
        realPath,
      }),
      { root: "/tmp/vibe-agent-creds-u", keep: "/tmp/vibe-agent-creds-u/run1" },
    );
    assertEquals(
      agentCredentialRootMask({
        root: "/tmp/vibe-agent-creds-u",
        ownDir: "/tmp/vibe-agent-creds-u/run1/deeper",
        keep: ["/work/checkout"],
        realPath,
      }),
      null,
    );
    assertEquals(
      agentCredentialRootMask({
        root: "/tmp/vibe-agent-creds-u",
        ownDir: "/elsewhere/run1",
        keep: ["/work/checkout"],
        realPath,
      }),
      null,
    );
    assertEquals(
      agentCredentialRootMask({
        root: "/tmp/vibe-agent-creds-u",
        ownDir: "/tmp/vibe-agent-creds-u/run1",
        keep: ["/tmp/vibe-agent-creds-u/checkout"],
        realPath,
      }),
      null,
    );
  },
});

Deno.test({
  name:
    "probeAgentCredentialMask is ok with a root mask and a sibling run present (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    // Needs unprivileged user namespaces: `unshare --user --mount` must be allowed.
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assertEquals(await probeAgentCredentialMask([], ownUid), { ok: true });
    const dir = await Deno.makeTempDir({ prefix: "agent_root_probe_5879_" });
    try {
      const root = `${Deno.realPathSync(dir)}/root`;
      await Deno.mkdir(`${root}/own`, { recursive: true });
      await Deno.mkdir(`${root}/other-run`);
      const result = await probeAgentCredentialMask([], ownUid, "unshare", [
        { root, keep: `${root}/own` },
      ]);
      assertEquals(result, { ok: true });
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "probeAgentCredentialMask refuses a uid mismatch, and a root mask whose kept directory is unreadable (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assert(ownUid !== null, "the worker's uid must be known");

    const mismatch = await probeAgentCredentialMask([], ownUid + 1);
    if (mismatch.ok) throw new Error("a uid mismatch was reported ok");
    assertStringIncludes(mismatch.reason, "uid mismatch");

    const dir = await Deno.makeTempDir({ prefix: "agent_root_refuse_5879_" });
    const root = `${Deno.realPathSync(dir)}/root`;
    const own = `${root}/own`;
    try {
      await Deno.mkdir(own, { recursive: true });
      await Deno.mkdir(`${root}/other-run`);
      // Control: the same fixture with a readable kept directory is ok.
      assertEquals(
        await probeAgentCredentialMask([], ownUid, "unshare", [
          { root, keep: own },
        ]),
        { ok: true },
      );
      await Deno.chmod(own, 0o000);
      const refused = await probeAgentCredentialMask([], ownUid, "unshare", [
        { root, keep: own },
      ]);
      if (refused.ok) {
        throw new Error("an unreadable kept directory must be refused");
      }
      assertStringIncludes(
        refused.reason,
        "is unreadable inside the namespace",
      );
      assertStringIncludes(refused.reason, own);
    } finally {
      await Deno.chmod(own, 0o700).catch(() => {});
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "makeAgentCredentialDir refuses a group/other-writable root and creates a 0700 child of a private one (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  ignore: Deno.build.os === "windows",
  async fn() {
    const bad = await Deno.makeTempDir({ prefix: "agent_cred_root_bad_" });
    const good = await Deno.makeTempDir({ prefix: "agent_cred_root_good_" });
    try {
      await Deno.chmod(bad, 0o777);
      const err = await makeAgentCredentialDir(bad).then(
        () => null,
        (e: unknown) => e as Error,
      );
      assert(err !== null, "a 0777 root must be refused");
      assertStringIncludes(err.message, "is not private");
      // The cause from hardenStateDir: a 0777 root is group/other accessible.
      assertStringIncludes(
        err.message,
        "group/other accessible (mode 0777, expected 0700)",
      );

      await Deno.chmod(good, 0o700);
      const child = await makeAgentCredentialDir(good);
      assertEquals(
        child.slice(0, child.lastIndexOf("/")),
        Deno.realPathSync(good),
      );
      assertEquals(Deno.statSync(child).mode! & 0o777, 0o700);
    } finally {
      await Deno.remove(bad, { recursive: true });
      await Deno.remove(good, { recursive: true });
    }
  },
});

/**
 * Writes a stub `unshare` into `dir`. It receives `--user --map-root-user
 * --mount -- /bin/sh -c <inner> <args>`, rewrites the inner script so every mask
 * mount is a no-op (a file or directory mask becomes `true`, and the root's
 * `mkdir` becomes `mkdir -p` so it tolerates the existing child), then execs the
 * real `unshare` with the rewritten script and the same arguments. The masks
 * therefore silently hide nothing, which is the failure the probe must catch.
 */
async function writeSilentMaskUnshare(dir: string): Promise<string> {
  const stub = `${dir}/vibe-unshare-silent`;
  await writeExecutableScript(
    stub,
    String.raw`#!/bin/sh
while [ "$1" != "--" ]; do shift; done
shift 3
inner=$(printf '%s' "$1" | sed -e 's/mount -t tmpfs -o mode=[0-9]*,size=4k none/true/g' -e 's/mount --bind \/dev\/null/true/g' -e 's/mount --no-canonicalize --bind \./true ./g' -e 's/mkdir -m 700/mkdir -p -m 700/g')
shift
exec unshare --user --map-root-user --mount -- /bin/sh -c "$inner" "$@"
`,
  );
  return stub;
}

Deno.test({
  name:
    "Issue #5973: the probe refuses when the worker process is reachable through /proc, and the real namespace denies it",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    const dir = await Deno.makeTempDir({ prefix: "agent_proc_probe_5973_" });
    // Owned by this test and inheriting its uid, as the worker process is.
    const worker = new Deno.Command("sleep", {
      args: ["60"],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).spawn();
    try {
      // Runs the command with no namespace at all: the masks are empty, so only
      // the process check can notice.
      const stub = `${dir}/unshare-without-namespaces`;
      await writeExecutableScript(
        stub,
        String.raw`#!/bin/sh
while [ "$1" != "--" ]; do shift; done
shift 3
inner=$(printf '%s' "$1" | sed -e 's/exec unshare .* -- env/exec env/')
shift
exec /bin/sh -c "$inner" "$@"
`,
      );
      const exposed = await probeAgentCredentialMask(
        [],
        ownUid,
        stub,
        [],
        worker.pid,
      );
      assertEquals(exposed.ok, false);
      if (exposed.ok) throw new Error("a reachable worker process passed");
      assertStringIncludes(exposed.reason, "still reachable through /proc");
      // Control: without a worker PID the same stub passes, so the refusal above
      // came from the process check.
      assertEquals(await probeAgentCredentialMask([], ownUid, stub), {
        ok: true,
      });
      assertEquals(
        await probeAgentCredentialMask([], ownUid, "unshare", [], worker.pid),
        { ok: true },
      );
    } finally {
      worker.kill("SIGKILL");
      await worker.status;
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "probeAgentCredentialMask refuses a file mask whose mount silently does not hide it, and the real unshare with the same mask is ok (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    // Needs unprivileged user namespaces: `unshare --user --mount` must be allowed.
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assertEquals(await probeAgentCredentialMask([], ownUid), { ok: true });
    const dir = await Deno.makeTempDir({ prefix: "agent_mask_silent_5879_" });
    try {
      const realDir = Deno.realPathSync(dir);
      const app = `${realDir}/app.pem`;
      await Deno.writeTextFile(app, "ghs_test_app_key_secret\n");
      const stub = await writeSilentMaskUnshare(realDir);

      // Control: the real unshare hides the file, so the same mask verifies.
      assertEquals(await probeAgentCredentialMask([app], ownUid), { ok: true });

      const refused = await probeAgentCredentialMask([app], ownUid, stub);
      if (refused.ok) {
        throw new Error("a mask that did not hide the file was reported ok");
      }
      assertStringIncludes(refused.reason, "masked path still readable");
      assertStringIncludes(refused.reason, app);
      // The file itself is untouched: the mask only ever existed in the namespace.
      assertEquals(
        await Deno.readTextFile(app),
        "ghs_test_app_key_secret\n",
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "probeAgentCredentialMask refuses a root mask whose tmpfs silently does not hide the other runs (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    // Needs unprivileged user namespaces: `unshare --user --mount` must be allowed.
    if (!await userNamespacesAvailable()) return;
    const ownUid = resolveOwnUid();
    assertEquals(await probeAgentCredentialMask([], ownUid), { ok: true });
    const dir = await Deno.makeTempDir({ prefix: "agent_root_silent_5879_" });
    try {
      const realDir = Deno.realPathSync(dir);
      const root = `${realDir}/root`;
      const own = `${root}/own`;
      await Deno.mkdir(own, { recursive: true });
      await Deno.mkdir(`${root}/other-run`);
      const stub = await writeSilentMaskUnshare(realDir);
      const rootMasks = [{ root, keep: own }];

      // Control: the real unshare overmounts the root, so the same mask verifies.
      assertEquals(
        await probeAgentCredentialMask([], ownUid, "unshare", rootMasks),
        { ok: true },
      );

      const refused = await probeAgentCredentialMask(
        [],
        ownUid,
        stub,
        rootMasks,
      );
      if (refused.ok) {
        throw new Error("a root that still listed another run was reported ok");
      }
      assertStringIncludes(
        refused.reason,
        "shows more than the run's own directory",
      );
      assertStringIncludes(refused.reason, root);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "agentCredentialMaskPaths resolves '..' before following symlinks, using the filesystem resolver (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "agent_mask_dotdot_5879_" });
    try {
      // Expectations use the real temp dir, which may sit under a symlinked /tmp.
      const realDir = Deno.realPathSync(dir);
      await Deno.mkdir(`${dir}/checkout/sub`, { recursive: true });
      // The candidate climbs from `sub` back to the checkout's ancestor, which
      // must be dropped.
      assertEquals(
        agentCredentialMaskPaths({
          workerGhConfigDir: `${dir}/checkout/sub/../..`,
          keep: [`${dir}/checkout`],
        }),
        [],
      );
      // Control: a '..' that leaves the checkout's ancestry is kept, by its real
      // path, even though `other/gh` does not exist.
      assertEquals(
        agentCredentialMaskPaths({
          workerGhConfigDir: `${dir}/checkout/../other/gh`,
          keep: [`${dir}/checkout`],
        }),
        [`${realDir}/other/gh`],
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "agentCredentialMaskPaths drops a missing-then-'..' candidate that reaches a symlink to the checkout's ancestor (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "agent_mask_combo_5879_" });
    try {
      await Deno.mkdir(`${dir}/checkout`);
      // `link` points at the temp dir, which is an ancestor of the checkout.
      await Deno.symlink(dir, `${dir}/link`);
      assertEquals(
        agentCredentialMaskPaths({
          workerGhConfigDir: `${dir}/missing/../link`,
          keep: [`${dir}/checkout`],
        }),
        [],
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test({
  name:
    "agentCredentialMaskPaths canonicalises the existing prefix of a candidate with a missing tail (Issue #5879)",
  permissions: { run: true, read: true, write: true, env: true },
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "agent_mask_tail_5879_" });
    try {
      const realDir = Deno.realPathSync(dir);
      await Deno.mkdir(`${dir}/real/checkout`, { recursive: true });
      // `keylink` is a symlink to a real directory, and `missing.pem` does not
      // exist, so the mask is the canonical prefix with the tail appended.
      await Deno.symlink(`${dir}/real`, `${dir}/keylink`);
      assertEquals(
        agentCredentialMaskPaths({
          appKeyPath: `${dir}/keylink/missing.pem`,
          keep: [`${dir}/real/checkout`],
        }),
        [`${realDir}/real/missing.pem`],
      );
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});
