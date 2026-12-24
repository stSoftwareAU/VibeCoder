/**
 * Tests for writing a script that is about to be executed (Issue #6143).
 *
 * Australian English spelling used throughout (behaviour, organisation).
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import { writeExecutableScript } from "../lib/executable_script.ts";

/** Scratch directory for scripts written by a test. */
async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "vibe-executable-script-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test({
  name:
    "writeExecutableScript - the content arrives byte for byte and the script runs",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withDir(async (dir) => {
      const path = `${dir}/s.sh`;
      const content = `#!/bin/sh
# "double" 'single' $HOME $(false) %s %d 100% \\n \\\\ \`tick\`
exit 7
`;

      await writeExecutableScript(path, content);

      assertEquals(await Deno.readTextFile(path), content);
      const { code } = await new Deno.Command(path, { stdin: "null" }).output();
      assertEquals(code, 7);
    });
  },
});

Deno.test({
  name:
    "writeExecutableScript - a write failure is loud, naming the path and cause",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    await withDir(async (dir) => {
      const path = `${dir}/missing/s.sh`;

      const error = await assertRejects(
        () => writeExecutableScript(path, "exit 0"),
        Error,
        path,
      );

      // dash and bash word the same failure differently.
      assert(
        /Directory nonexistent|No such file or directory/.test(error.message),
        error.message,
      );
    });
  },
});

/** The paths among `paths` this process holds a descriptor open to write. */
async function openForWriting(paths: string[]): Promise<string[]> {
  // A child `ls`: Deno refuses reads under /proc without extra permission. Its
  // exit code is ignored, as its own listing descriptor vanishes under it.
  const { stdout } = await new Deno.Command("ls", {
    args: ["-l", `/proc/${Deno.pid}/fd`],
    stdin: "null",
  }).output();
  // The link's mode shows the access: `l-wx` write-only, `lrwx` read-write.
  const writable = new TextDecoder().decode(stdout).split("\n")
    .filter((line) => /^l.w/.test(line));
  return paths.filter((path) =>
    writable.some((line) => line.endsWith(` -> ${path}`))
  );
}

Deno.test({
  name:
    "writeExecutableScript - this process never holds the script open for writing",
  // Linux only: the ETXTBSY inspection relies on /proc.
  ignore: Deno.build.os !== "linux",
  fn: async () => {
    await withDir(async (dir) => {
      const fifo = `${dir}/script.fifo`;
      const control = `${dir}/control.txt`;
      const { success } = await new Deno.Command("mkfifo", {
        args: [fifo],
        stdin: "null",
      }).output();
      assert(success, "mkfifo failed");
      // Above the 64 KiB pipe buffer, so the writer blocks mid-write; below
      // Linux's 128 KiB limit on a single argument.
      const content = "x".repeat(100_000);
      const held = await Deno.open(control, { write: true, create: true });
      try {
        const writing = writeExecutableScript(fifo, content);
        // Resolves once the writer has the FIFO open.
        const reader = await Deno.open(fifo, { read: true });
        let open: string[];
        let received: string;
        try {
          open = await openForWriting([fifo, control]);
        } finally {
          // Draining lets the writer finish; `text()` closes the reader.
          received = await new Response(reader.readable).text();
          await writing;
        }
        // The control proves the listing does show a descriptor held here.
        assertEquals(open, [control]);
        assertEquals(received, content);
      } finally {
        held.close();
      }
    });
  },
});
