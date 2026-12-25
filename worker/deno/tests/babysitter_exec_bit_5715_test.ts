/**
 * The babysitter's host commit restores an executable bit that a repair's edit
 * dropped, so a CI step that runs the edited script does not fail with
 * "Permission denied" (Issues #5715, #6100).
 *
 * Uses Australian English spelling (behaviour, colour, organisation, etc.)
 */
import {
  NO_HOST_GIT_CONFIG,
  NO_HOST_HOOKS_ARGS,
} from "./support/no_host_git_config.ts";
import { assert, assertEquals } from "@std/assert";
import {
  mergeBaseForRepair,
  validateAndCommit,
} from "../commands/fleet_pr_babysitter.ts";

type Git = (...args: string[]) => Promise<string>;

const bot = { login: "test-app[bot]", id: "12345" };

/** An empty repository on `main` with a user configured. */
async function emptyRepo(): Promise<{ dir: string; git: Git }> {
  const dir = await Deno.makeTempDir();
  const git: Git = async (...args) => {
    const out = await new Deno.Command("git", {
      args: [...NO_HOST_HOOKS_ARGS, ...args],
      cwd: dir,
      stdin: "null",
      env: { ...NO_HOST_GIT_CONFIG },
    }).output();
    assert(out.success, new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "Test");
  await git("config", "user.email", "test@example.invalid");
  return { dir, git };
}

/** Write a file at a mode, creating its directory. */
async function put(
  dir: string,
  path: string,
  content: string,
  mode: number,
): Promise<void> {
  const full = `${dir}/${path}`;
  await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
  await Deno.writeTextFile(full, content);
  await Deno.chmod(full, mode);
}

/** The mode HEAD records for a path. */
async function headMode(git: Git, path: string): Promise<string> {
  return (await git("ls-tree", "HEAD", "--", path)).split(/\s+/)[0] ?? "";
}

/** Replace a file the way an agent's edit tool does: a new file, default mode. */
async function replaceAtDefaultMode(
  dir: string,
  path: string,
  content: string,
): Promise<void> {
  await Deno.remove(`${dir}/${path}`);
  await Deno.writeTextFile(`${dir}/${path}`, content);
  await Deno.chmod(`${dir}/${path}`, 0o644);
}

Deno.test("an edited script whose executable bit the edit dropped is committed executable (Issue #5715)", async () => {
  const { dir, git } = await emptyRepo();
  try {
    await put(dir, "scripts/test-a.sh", "#!/bin/sh\necho one\n", 0o755);
    await put(dir, "notes.txt", "one\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "initial");

    await replaceAtDefaultMode(
      dir,
      "scripts/test-a.sh",
      "#!/bin/sh\necho two\n",
    );
    await Deno.writeTextFile(`${dir}/notes.txt`, "two\n");
    await validateAndCommit(dir, 7, bot);

    assertEquals(await headMode(git, "scripts/test-a.sh"), "100755");
    assertEquals(await headMode(git, "notes.txt"), "100644");
    assertEquals(
      await git("show", "HEAD:scripts/test-a.sh"),
      "#!/bin/sh\necho two",
    );
    assertEquals(await git("status", "--porcelain"), "");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a mode change with no content change is committed as the repair made it", async () => {
  const { dir, git } = await emptyRepo();
  try {
    await put(dir, "tool.sh", "#!/bin/sh\necho hi\n", 0o755);
    await git("add", ".");
    await git("commit", "-q", "-m", "initial");

    await Deno.chmod(`${dir}/tool.sh`, 0o644);
    await validateAndCommit(dir, 7, bot);

    assertEquals(await headMode(git, "tool.sh"), "100644");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an added script is not guessed executable", async () => {
  const { dir, git } = await emptyRepo();
  try {
    await put(dir, "keep.txt", "keep\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "initial");

    await put(dir, "scripts/new.sh", "#!/bin/sh\necho new\n", 0o644);
    await validateAndCommit(dir, 7, bot);

    assertEquals(await headMode(git, "scripts/new.sh"), "100644");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("after a base merge, a mode the base itself dropped is kept", async () => {
  const { dir, git } = await emptyRepo();
  try {
    await put(dir, "tool.sh", "#!/bin/sh\necho one\n", 0o755);
    await put(dir, "shared.txt", "shared\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "initial");
    await git("checkout", "-q", "-b", "feature");
    await put(dir, "feature.txt", "feature\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "feature");

    // The base deliberately changes tool.sh and drops its executable bit.
    await git("checkout", "-q", "main");
    await put(dir, "tool.sh", "#!/bin/sh\necho two\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "base drops the bit");
    await git("update-ref", "refs/remotes/origin/main", "HEAD");
    await git("checkout", "-q", "feature");

    const sync = await mergeBaseForRepair(dir, "main");
    assert(sync.kind === "merged");
    await Deno.writeTextFile(`${dir}/feature.txt`, "feature, fixed\n");
    await validateAndCommit(dir, 7, bot, {
      checkBaseline: sync.tree,
      mergedBase: "main",
    });

    assertEquals(await headMode(git, "tool.sh"), "100644");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("after a clean base merge, a script the base added executable keeps its bit when the repair rewrites it", async () => {
  const { dir, git } = await emptyRepo();
  try {
    await put(dir, "shared.txt", "shared\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "initial");
    await git("checkout", "-q", "-b", "feature");
    await put(dir, "feature.txt", "feature\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "feature");

    // The base adds an executable script the PR branch does not have.
    await git("checkout", "-q", "main");
    await put(dir, "scripts/added.sh", "#!/bin/sh\necho base\n", 0o755);
    await git("add", ".");
    await git("commit", "-q", "-m", "base adds a script");
    await git("update-ref", "refs/remotes/origin/main", "HEAD");
    await git("checkout", "-q", "feature");

    const sync = await mergeBaseForRepair(dir, "main");
    assert(sync.kind === "merged");
    // Against HEAD this path is an add (no earlier mode to restore); against
    // the merged tree it is a 100755 to 100644 edit.
    await replaceAtDefaultMode(
      dir,
      "scripts/added.sh",
      "#!/bin/sh\necho base, fixed\n",
    );
    await validateAndCommit(dir, 7, bot, {
      checkBaseline: sync.tree,
      mergedBase: "main",
    });

    assertEquals(await headMode(git, "scripts/added.sh"), "100755");
    assertEquals(
      await git("show", "HEAD:scripts/added.sh"),
      "#!/bin/sh\necho base, fixed",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("after a conflicted base merge, a mode the base itself dropped is kept", async () => {
  const { dir, git } = await emptyRepo();
  try {
    await put(dir, "tool.sh", "#!/bin/sh\necho one\n", 0o755);
    await put(dir, "own.sh", "#!/bin/sh\necho own\n", 0o755);
    await put(dir, "shared.txt", "shared\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "initial");
    await git("checkout", "-q", "-b", "feature");
    await put(dir, "shared.txt", "feature\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "feature");

    // The base conflicts in shared.txt, and also edits tool.sh and drops its
    // executable bit.
    await git("checkout", "-q", "main");
    await put(dir, "shared.txt", "base\n", 0o644);
    await put(dir, "tool.sh", "#!/bin/sh\necho two\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "base drops the bit");
    await git("update-ref", "refs/remotes/origin/main", "HEAD");
    await git("checkout", "-q", "feature");

    const sync = await mergeBaseForRepair(dir, "main");
    assert(sync.kind === "conflicted");
    // The repair resolves the conflict, and its edit tool also drops the bit
    // on a script of the PR's own.
    await Deno.writeTextFile(`${dir}/shared.txt`, "feature and base\n");
    await replaceAtDefaultMode(dir, "own.sh", "#!/bin/sh\necho own, fixed\n");
    // The arguments the production caller passes after a conflicted merge.
    await validateAndCommit(dir, 7, bot, {
      checkBaseline: "HEAD",
      mergedBase: "main",
    });

    assertEquals(await headMode(git, "tool.sh"), "100644");
    assertEquals(await headMode(git, "own.sh"), "100755");
    assertEquals(await git("status", "--porcelain"), "");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("after a conflicted base merge, a script the base added executable keeps its bit when the repair rewrites it (Issue #6100)", async () => {
  const { dir, git } = await emptyRepo();
  try {
    await put(dir, "shared.txt", "shared\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "initial");
    await git("checkout", "-q", "-b", "feature");
    await put(dir, "shared.txt", "feature\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "feature");

    // The base conflicts in shared.txt and adds two executable scripts and a
    // plain one that the PR branch does not have.
    await git("checkout", "-q", "main");
    await put(dir, "shared.txt", "base\n", 0o644);
    await put(dir, "scripts/edited.sh", "#!/bin/sh\necho base\n", 0o755);
    await put(dir, "scripts/chmod-only.sh", "#!/bin/sh\necho two\n", 0o755);
    await put(dir, "scripts/sourced.sh", "echo sourced\n", 0o644);
    await git("add", ".");
    await git("commit", "-q", "-m", "base adds scripts");
    await git("update-ref", "refs/remotes/origin/main", "HEAD");
    await git("checkout", "-q", "feature");

    const sync = await mergeBaseForRepair(dir, "main");
    assert(sync.kind === "conflicted");
    await Deno.writeTextFile(`${dir}/shared.txt`, "feature and base\n");
    await replaceAtDefaultMode(
      dir,
      "scripts/edited.sh",
      "#!/bin/sh\necho base, fixed\n",
    );
    await replaceAtDefaultMode(dir, "scripts/sourced.sh", "echo fixed\n");
    // A deliberate chmod with no edit, and a script of the repair's own.
    await Deno.chmod(`${dir}/scripts/chmod-only.sh`, 0o644);
    await put(dir, "scripts/new.sh", "#!/bin/sh\necho new\n", 0o644);
    await validateAndCommit(dir, 7, bot, {
      checkBaseline: "HEAD",
      mergedBase: "main",
    });

    assertEquals(await headMode(git, "scripts/edited.sh"), "100755");
    assertEquals(
      await git("show", "HEAD:scripts/edited.sh"),
      "#!/bin/sh\necho base, fixed",
    );
    assertEquals(await headMode(git, "scripts/sourced.sh"), "100644");
    assertEquals(await headMode(git, "scripts/chmod-only.sh"), "100644");
    assertEquals(await headMode(git, "scripts/new.sh"), "100644");
    assertEquals(await git("status", "--porcelain"), "");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
