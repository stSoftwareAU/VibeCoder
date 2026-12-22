/** Disable dumpability after exec, before same-UID generated children start. */
export function protectEvalParent(): void {
  const libc = Deno.dlopen(
    `/lib/${Deno.build.arch}-linux-gnu/libc.so.6`,
    {
      prctl: {
        parameters: ["i32", "u64", "u64", "u64", "u64"],
        result: "i32",
      },
    },
  );
  try {
    if (
      libc.symbols.prctl(4, 0n, 0n, 0n, 0n) !== 0 ||
      libc.symbols.prctl(3, 0n, 0n, 0n, 0n) !== 0
    ) throw new Error("trusted parent cannot disable dumpability");
  } finally {
    libc.close();
  }
  console.log("CAPSEC_PARENT_PROTECTED");
}
