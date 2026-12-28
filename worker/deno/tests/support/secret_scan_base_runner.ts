/**
 * Child process of `secret_scan_corpus.ts` `baseVerdicts` (Issue #6278):
 * loads the base commit's fleet secret scanner from the path in its first
 * argument, reads a JSON array of diffs on stdin and prints, for each, whether
 * that scanner reports any finding. Run in its own process so the base and
 * branch module graphs never mix.
 */
const [scannerPath] = Deno.args;
if (!scannerPath) {
  throw new Error("usage: secret_scan_base_runner.ts <scanner>");
}
const scanner = await import(new URL(`file://${scannerPath}`).href) as {
  scanSecretExposure: (
    diff: string,
    defaultBranch: string | null,
  ) => { findings: unknown[] };
};
const diffs = JSON.parse(
  new TextDecoder().decode(
    await new Response(Deno.stdin.readable).arrayBuffer(),
  ),
) as string[];
console.log(JSON.stringify(
  diffs.map((d) => scanner.scanSecretExposure(d, "main").findings.length > 0),
));
