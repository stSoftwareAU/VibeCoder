/**
 * Host prerequisite for the tests that need unprivileged user namespaces
 * (Issue #5879). Checked independently of the code under test.
 *
 * Uses Australian English throughout (behaviour, colour, organisation, etc.).
 */

/**
 * The prerequisite for every namespace test: `unshare --user --map-root-user
 * --mount true` must succeed. Returns false after a `skipped:` warning naming
 * the reason where the host refuses it, so the caller can return early.
 */
export async function userNamespacesAvailable(): Promise<boolean> {
  const out = await new Deno.Command("unshare", {
    args: ["--user", "--map-root-user", "--mount", "true"],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output().catch((err: unknown) => err);
  if (out instanceof Error || !(out as Deno.CommandOutput).success) {
    const reason = out instanceof Error
      ? out.message
      : new TextDecoder().decode((out as Deno.CommandOutput).stderr)
        .split("\n")[0];
    console.warn(
      `skipped: unprivileged user namespaces unavailable on this host (${reason})`,
    );
    return false;
  }
  return true;
}
